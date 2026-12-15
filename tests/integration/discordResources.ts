import assert from "node:assert/strict";
import { once } from "node:events";
import {
  AuditLogEvent,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  OverwriteType,
  PermissionFlagsBits as P,
  REST,
  Routes,
  type APIApplication,
  type APIGuild,
  type APIGuildChannel,
  type APIRole,
  type APIUser,
  type Guild,
  type Message,
  type MessageCreateOptions,
  type TextChannel,
} from "discord.js";
import { ConfigManager } from "../../src/ConfigManager";
import {
  createTeamResource,
  definitiveCreateFailure,
  type CreationRequest,
} from "../../src/logic/EventTeamDiscordResources";
import { discordErrorCode } from "../../src/util/DiscordFailures";
import {
  assertDiscordTarget,
  DiscordRunLedger,
  DiscordTargetError,
  type OwnedResource,
  type ResourceKind,
} from "./discordSafety";

export const noMentions = { parse: [] as [], repliedUser: false };
export const info = (message: string) => console.log("IT INFO " + message);

export async function connectDiscord(client: Client) {
  const config = ConfigManager.getConfig();
  const token = process.env.BOT_TOKEN;
  const appId = process.env.APP_ID;
  if (
    config.dev.enabled !== true ||
    !/^\d{17,20}$/.test(config.dev.guildId) ||
    !appId ||
    !/^\d{17,20}$/.test(appId) ||
    !token
  )
    throw new DiscordTargetError(
      "Development guild or bot configuration missing"
    );
  info("Verifying authenticated bot and application");
  const rest = new REST({ retries: 0, timeout: 8000 }).setToken(token);
  const bot = (await rest.get(Routes.user())) as APIUser;
  const application = (await rest.get(
    Routes.oauth2CurrentApplication()
  )) as APIApplication;
  if (!bot.bot || bot.id !== appId || application.id !== appId)
    throw new DiscordTargetError(
      "Bot/application identity does not match APP_ID"
    );
  info("Verifying configured guild and channel and role anchors");
  const id = config.dev.guildId;
  const guild = (await rest.get(Routes.guild(id))) as APIGuild;
  const channels = (await rest.get(
    Routes.guildChannels(id)
  )) as APIGuildChannel<ChannelType>[];
  const roles = (await rest.get(Routes.guildRoles(id))) as APIRole[];
  assertDiscordTarget(config.dev, appId, bot, application.id, guild, [
    {
      configured: Object.values(config.channels).filter(Boolean),
      fetched: channels.map((c) => c.id),
    },
    {
      configured: Object.values(config.roles).filter(Boolean),
      fetched: roles.map((r) => r.id),
    },
  ]);
  if (
    !channels.some(
      (c) =>
        c.id === config.channels.announcements &&
        c.type === ChannelType.GuildText
    ) ||
    !channels.some(
      (c) =>
        c.id === config.channels.botCommands && c.type === ChannelType.GuildText
    ) ||
    !roles.some((r) => r.id === config.roles.organiserRole && r.id !== id)
  )
    throw new DiscordTargetError(
      "Required development text channel or organiser role anchor invalid"
    );
  info("Configured dev guild and bot application verified");
  // Voice states are needed to avoid deleting an occupied test room.
  // No interaction, message or application event listeners are installed.
  const ready = once(client, Events.ClientReady, {
    signal: AbortSignal.timeout(15000),
  });
  await Promise.all([client.login(token), ready]);
  const target = await client.guilds.fetch(id);
  if (client.user?.id !== appId || target.id !== id)
    throw new DiscordTargetError("Gateway bot or guild identity mismatch");
  const member = await target.members.fetchMe({ force: true });
  if (
    !member.permissions.has(
      P.ManageChannels |
        P.ManageRoles |
        P.ViewAuditLog |
        P.ViewChannel |
        P.SendMessages |
        P.ReadMessageHistory |
        P.AddReactions |
        P.AttachFiles |
        P.EmbedLinks |
        P.MentionEveryone |
        P.Connect |
        P.Speak
    )
  )
    throw new DiscordTargetError("Bot lacks required test guild permissions");
  return target;
}

export function minimalClient() {
  return new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    rest: { retries: 0, timeout: 8000 },
    allowedMentions: noMentions,
  });
}

const types = {
  category: ChannelType.GuildCategory,
  text: ChannelType.GuildText,
  voice: ChannelType.GuildVoice,
} as const;

export class DiscordResources {
  readonly ledger = new DiscordRunLedger();
  private readonly messages = new Map<string, string>();
  private readonly existing: Set<string>;
  constructor(
    readonly guild: Guild,
    existing: readonly string[],
    private readonly stopped: () => boolean
  ) {
    this.existing = new Set(existing);
  }

  private record(id: string, kind: ResourceKind, parentId?: string) {
    assert(!this.existing.has(id), "Existing resource cannot be owned");
    this.ledger.record({ id, kind, parentId });
    info("Created " + kind + " " + id);
    return id;
  }

  private async creation(
    kind: ResourceKind,
    reason: string,
    parentId: string | undefined,
    create: () => Promise<string>
  ) {
    assert(!this.stopped(), "Run interrupted");
    assert(this.ledger.entries().length < 16);
    if (parentId) assert.equal(this.ledger.require(parentId).kind, "category");
    info("Creation audit reason " + reason);
    try {
      const id = await create();
      return this.record(id, kind, parentId);
    } catch (error) {
      if (definitiveCreateFailure(error)) throw error;
      this.ledger.uncertain.add(reason);
      // A timeout may mean Discord committed the POST. Never repeat it.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt)
          await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
        try {
          const logs = await this.guild.fetchAuditLogs({
            type:
              kind === "role"
                ? AuditLogEvent.RoleCreate
                : AuditLogEvent.ChannelCreate,
            limit: 50,
          });
          const ids = [
            ...new Set(
              logs.entries
                .filter(
                  (e) =>
                    e.reason === reason &&
                    e.executorId === this.guild.client.user?.id &&
                    e.targetId
                )
                .map((e) => e.targetId!)
            ),
          ];
          if (ids.length === 1 && !this.existing.has(ids[0])) {
            const recovered = this.record(ids[0], kind, parentId);
            this.ledger.uncertain.delete(reason);
            info("Recovered exact creation audit evidence");
            return recovered;
          }
        } catch {
          // Continue bounded audit reconciliation; leave uncertainty visible.
        }
      }
      throw new Error("Resource creation outcome unverified");
    }
  }

  async category() {
    const reason = this.ledger.run + "-category";
    return this.creation("category", reason, undefined, async () => {
      const response = (await this.guild.client.rest.post(
        Routes.guildChannels(this.guild.id),
        {
          reason,
          body: {
            name: this.ledger.run,
            type: ChannelType.GuildCategory,
            permission_overwrites: [
              {
                id: this.guild.id,
                type: OverwriteType.Role,
                deny: P.ViewChannel.toString(),
                allow: "0",
              },
              {
                id: this.guild.client.user!.id,
                type: OverwriteType.Member,
                deny: "0",
                allow: (
                  P.ViewChannel |
                  P.ManageChannels |
                  P.ManageRoles |
                  P.SendMessages |
                  P.ReadMessageHistory
                ).toString(),
              },
            ],
          },
        }
      )) as { id: string };
      return response.id;
    });
  }

  create = async (request: CreationRequest) => {
    assert.equal(request.guild.id, this.guild.id);
    assert(request.resource === "role" || request.parentId);
    return this.creation(
      request.resource,
      request.reason,
      request.parentId,
      () => createTeamResource(request)
    );
  };

  async role(label: string) {
    return this.create({
      guild: this.guild,
      resource: "role",
      name: this.ledger.run + "-" + label,
      reason: this.ledger.run + "-" + label,
    });
  }

  async text(id: string) {
    assert.equal(this.ledger.require(id).kind, "text");
    const channel = await this.guild.channels.fetch(id, { force: true });
    assert(channel?.type === ChannelType.GuildText);
    assert.equal(channel.parentId, this.ledger.require(id).parentId);
    return channel;
  }

  trackMessage(message: Message) {
    assert.equal(message.guildId, this.guild.id);
    assert.equal(message.author.id, this.guild.client.user?.id);
    assert.equal(this.ledger.require(message.channelId).kind, "text");
    if (!this.messages.has(message.id)) info("Created message " + message.id);
    this.messages.set(message.id, message.channelId);
  }

  async send(channel: TextChannel, payload: MessageCreateOptions) {
    assert(!this.stopped(), "Run interrupted");
    assert.equal(this.ledger.require(channel.id).kind, "text");
    assert.equal(channel.guild.id, this.guild.id);
    const sent = await channel.send({
      ...payload,
      allowedMentions: noMentions,
    });
    this.trackMessage(sent);
    const fetched = await channel.messages.fetch({
      message: sent.id,
      force: true,
    });
    assert.equal(fetched.id, sent.id);
    assert.equal(fetched.author.id, this.guild.client.user?.id);
    assert.equal(fetched.mentions.everyone, false);
    return fetched;
  }

  async deleteMessage(message: Message) {
    assert.equal(this.messages.get(message.id), message.channelId);
    await message.delete();
  }

  private async channel(resource: OwnedResource) {
    assert(resource.kind !== "role");
    try {
      const channel = await this.guild.channels.fetch(resource.id, {
        force: true,
      });
      if (channel) {
        assert.equal(channel.guild.id, this.guild.id);
        assert.equal(channel.type, types[resource.kind]);
        assert.equal(channel.parentId, resource.parentId ?? null);
      }
      return channel;
    } catch (error) {
      if (discordErrorCode(error) === 10003) return null;
      throw error;
    }
  }

  private async remove(resource: OwnedResource) {
    this.ledger.require(resource.id);
    assert(!this.existing.has(resource.id));
    if (resource.kind === "role") {
      const role = (await this.guild.roles.fetch()).get(resource.id);
      if (role) await role.delete(this.ledger.run);
    } else {
      const channel = await this.channel(resource);
      if (channel?.type === ChannelType.GuildCategory) {
        const children = (await this.guild.channels.fetch()).filter(
          (c) => c?.parentId === channel.id
        );
        // Do not detach an unrelated child or an unverified remaining resource.
        assert.equal(children.size, 0);
      }
      if (channel?.type === ChannelType.GuildVoice)
        assert.equal(channel.members.size, 0);
      if (channel) await channel.delete(this.ledger.run);
    }
  }

  async cleanup() {
    const failures = await this.ledger.cleanup(
      (r) => this.remove(r),
      async (r) =>
        r.kind === "role"
          ? !(await this.guild.roles.fetch()).has(r.id)
          : !(await this.channel(r))
    );
    for (const id of failures) info("Cleanup requires inspection " + id);
    if (!failures.length)
      info(
        "Discord cleanup verified - all tracked channels roles and contained messages absent"
      );
    return failures;
  }
}
