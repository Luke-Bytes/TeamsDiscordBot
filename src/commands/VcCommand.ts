import {
  ChatInputCommandInteraction,
  ButtonInteraction,
  ModalSubmitInteraction,
  MessageFlags,
  UserSelectMenuInteraction,
  GuildMember,
  SlashCommandBuilder,
} from "discord.js";
import { Command } from "./CommandInterface";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { DiscordUtil } from "../util/DiscordUtil";
import {
  TempVoiceChannelManager,
  TemporaryVoiceChannelRecord,
} from "../logic/TempVoiceChannelManager";
import { PrismaUtils } from "../util/PrismaUtils";
import { VcInteractionPanel, VC_NAMESPACE } from "./VcInteractionPanel";
import { normalizeVcName, vcCreationError } from "./VcCreation";
import { escapeText } from "../util/Utils";

type ResolvedUsers = {
  userIds: string[];
  unresolved: string[];
};

export default class VcCommand implements Command {
  public name = "vc";
  public description = "Create and manage your temporary voice channel";
  public interactionNamespace = VC_NAMESPACE;
  public buttonIds = [
    "ux:vc:public:",
    "ux:vc:private:",
    "ux:vc:limit:",
    "ux:vc:delete:",
    "ux:vc:confirm-delete:",
    "ux:vc:cancel:",
    "ux:vc:lock:",
    "ux:vc:unlock:",
    "ux:vc:refresh:",
  ];
  public userSelectMenuIds = ["ux:vc:invite:", "ux:vc:remove:"];
  public modalIds = ["ux:vc:create:", "ux:vc:set-limit:"];
  private readonly panel: VcInteractionPanel;

  public constructor(public readonly manager = new TempVoiceChannelManager()) {
    this.panel = new VcInteractionPanel(manager);
  }

  public isOwnedNavigationControl(interaction: ButtonInteraction) {
    return this.panel.isOwnedNavigation(interaction);
  }
  public handleButtonPress(interaction: ButtonInteraction) {
    return this.panel.handle(interaction);
  }
  public handleUserSelectMenu(interaction: UserSelectMenuInteraction) {
    return this.panel.handle(interaction);
  }
  public handleModalSubmit(interaction: ModalSubmitInteraction) {
    return this.panel.handle(interaction);
  }

  public data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description)
    .addSubcommand((subcommand) =>
      subcommand
        .setName("manage")
        .setDescription(
          "Create or manage your voice channel using an interactive panel"
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("create")
        .setDescription("Create a temporary voice channel")
        .addStringOption((option) =>
          option
            .setName("name")
            .setDescription("Voice channel name")
            .setRequired(true)
        )
        .addIntegerOption((option) =>
          option
            .setName("user-limit")
            .setDescription("Maximum users allowed in the channel")
            .setMinValue(0)
            .setMaxValue(99)
        )
        .addIntegerOption((option) =>
          option
            .setName("auto-lock-minutes")
            .setDescription("Automatically lock after this many minutes")
            .setMinValue(1)
            .setMaxValue(720)
        )
        .addBooleanOption((option) =>
          option
            .setName("private")
            .setDescription("Only invited users can connect at first")
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("delete")
        .setDescription("Delete your temporary voice channel")
        .addUserOption((option) =>
          option
            .setName("user")
            .setDescription("Owner to target, organisers only")
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName("lock").setDescription("Lock your temporary VC")
    )
    .addSubcommand((subcommand) =>
      subcommand.setName("unlock").setDescription("Unlock your temporary VC")
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("add")
        .setDescription("Invite users by mention, Discord ID, or latest IGN")
        .addStringOption((option) =>
          option
            .setName("users")
            .setDescription("Space-separated users")
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("remove")
        .setDescription("Remove users from your temporary VC")
        .addStringOption((option) =>
          option
            .setName("users")
            .setDescription("Space-separated users")
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("limit")
        .setDescription("Update your temporary VC user limit")
        .addIntegerOption((option) =>
          option
            .setName("user-limit")
            .setDescription("Maximum users allowed in the channel")
            .setRequired(true)
            .setMinValue(0)
            .setMaxValue(99)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("info")
        .setDescription("Show temporary VC details")
        .addUserOption((option) =>
          option
            .setName("user")
            .setDescription("Owner to inspect, organisers only")
        )
    );

  public async execute(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    if (!PermissionsUtil.isChannel(interaction, "botCommands")) {
      await this.reply(
        interaction,
        "This command can only be used in the bot commands channel."
      );
      return;
    }

    if (!interaction.inGuild() || !interaction.guild) {
      await this.reply(
        interaction,
        "This command can only be used in a server."
      );
      return;
    }

    const subcommand = interaction.options.getSubcommand(true);
    if (subcommand === "manage") {
      await this.panel.open(interaction);
      return;
    }
    if (subcommand === "create") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await this.create(interaction);
      return;
    }

    await interaction.deferReply();
    if (subcommand === "delete") {
      await this.delete(interaction);
      return;
    }

    if (subcommand === "info") {
      await this.info(interaction);
      return;
    }

    const record = await this.requireOwnedRecord(interaction);
    if (!record) return;

    if (subcommand === "lock") {
      await this.manager.lock(record, interaction.guild);
      await this.reply(interaction, `Locked <#${record.channelId}>.`);
      return;
    }

    if (subcommand === "unlock") {
      await this.manager.unlock(record, interaction.guild);
      await this.reply(interaction, `Unlocked <#${record.channelId}>.`);
      return;
    }

    if (subcommand === "add") {
      await this.add(interaction, record);
      return;
    }

    if (subcommand === "remove") {
      await this.remove(interaction, record);
      return;
    }

    if (subcommand === "limit") {
      const userLimit = interaction.options.getInteger("user-limit", true);
      await this.manager.setUserLimit(record, interaction.guild, userLimit);
      await this.reply(
        interaction,
        `Updated <#${record.channelId}> user limit.`
      );
    }
  }

  private async create(interaction: ChatInputCommandInteraction) {
    const normalizedName = normalizeVcName(
      interaction.options.getString("name", true)
    );
    const userLimit = interaction.options.getInteger("user-limit");
    const autoLockMinutes = interaction.options.getInteger("auto-lock-minutes");
    const error = vcCreationError(normalizedName, userLimit, autoLockMinutes);
    if (error) {
      await this.reply(interaction, error);
      return;
    }

    const result = await this.manager.create({
      guild: interaction.guild!,
      ownerId: interaction.user.id,
      name: normalizedName,
      userLimit,
      autoLockMinutes,
      private: interaction.options.getBoolean("private") ?? false,
    });

    if (!result.ok && result.reason !== "exists") {
      await this.reply(
        interaction,
        result.reason === "missing_category"
          ? "Temporary voice channels are not configured yet."
          : "Your room creation could not be verified. Contact an organiser to review it before creating another room."
      );
      return;
    }

    const actor = {
      guildId: interaction.guild!.id,
      channelId: interaction.channelId,
      userId: interaction.user.id,
    };
    const message = result.ok
      ? `Created <#${result.record.channelId}>. It expires ${this.discordTimestamp(result.record.expiresAt)}.`
      : `You already own <#${result.record.channelId}>.`;
    await interaction.editReply(
      await this.panel.payload(
        actor,
        interaction.guild!,
        result.record,
        message
      )
    );
  }

  private async delete(interaction: ChatInputCommandInteraction) {
    const targetOwnerId = await this.getTargetOwnerId(interaction);
    if (!targetOwnerId) return;

    const deleted = await this.manager.deleteForOwner(
      interaction.guild!,
      targetOwnerId
    );
    if (!deleted) {
      await this.reply(interaction, "No temporary voice channel was found.");
      return;
    }

    await this.reply(interaction, `Deleted temporary VC "${deleted.name}".`);
  }

  private async info(interaction: ChatInputCommandInteraction) {
    const targetOwnerId = await this.getTargetOwnerId(interaction);
    if (!targetOwnerId) return;

    const record = await this.manager.findByOwner(
      interaction.guild!.id,
      targetOwnerId
    );
    if (!record) {
      await this.reply(interaction, "No temporary voice channel was found.");
      return;
    }

    const channel = await this.manager
      .getVoiceChannel(interaction.guild!, record)
      .catch(() => null);
    const limit = !channel
      ? "Unavailable"
      : channel.userLimit
        ? String(channel.userLimit)
        : "Unlimited";
    await this.reply(
      interaction,
      [
        `Channel: <#${record.channelId}>`,
        `Owner: <@${record.ownerId}>`,
        `Locked: ${record.locked ? "Yes" : "No"}`,
        `Limit: ${limit}`,
        `Resource: ${channel ? "Available" : "Unavailable / unverified"}`,
        `Invited: ${record.invitedUserIds.length}`,
        `Expires: ${this.discordTimestamp(record.expiresAt)}`,
        ...(targetOwnerId === interaction.user.id
          ? ["Use /vc manage for interactive controls."]
          : []),
      ].join("\n")
    );
  }

  private async add(
    interaction: ChatInputCommandInteraction,
    record: TemporaryVoiceChannelRecord
  ) {
    const resolved = await this.resolveUsers(
      interaction.options.getString("users", true)
    );
    if (resolved.userIds.length > 0) {
      const result = await this.manager.addUsers(
        record,
        interaction.guild!,
        resolved.userIds
      );
      resolved.userIds = result.added;
      resolved.unresolved.push(...result.failed);
    }

    await this.reply(interaction, this.formatBulkResult("Added", resolved));
  }

  private async remove(
    interaction: ChatInputCommandInteraction,
    record: TemporaryVoiceChannelRecord
  ) {
    const resolved = await this.resolveUsers(
      interaction.options.getString("users", true)
    );
    let disconnected: string[] = [];
    if (resolved.userIds.length > 0) {
      const result = await this.manager.removeUsers(
        record,
        interaction.guild!,
        resolved.userIds
      );
      disconnected = result.disconnected;
      resolved.userIds = result.removed;
      resolved.unresolved.push(...result.failed);
      if (result.disconnectUnverified.length)
        resolved.unresolved.push(
          ...result.disconnectUnverified.map(
            (id) => `disconnect unverified for <@${id}>`
          )
        );
    }

    const lines = [this.formatBulkResult("Removed", resolved)];
    if (disconnected.length > 0) {
      lines.push(
        `Disconnected: ${disconnected.map((id) => `<@${id}>`).join(", ")}`
      );
    }
    await this.reply(interaction, lines.join("\n"));
  }

  private async requireOwnedRecord(
    interaction: ChatInputCommandInteraction
  ): Promise<TemporaryVoiceChannelRecord | null> {
    const record = await this.manager.findByOwner(
      interaction.guild!.id,
      interaction.user.id
    );
    if (!record) {
      await this.reply(
        interaction,
        "You do not own a temporary voice channel."
      );
      return null;
    }
    return record;
  }

  private async getTargetOwnerId(
    interaction: ChatInputCommandInteraction
  ): Promise<string | null> {
    const targetUser = interaction.options.getUser("user");
    const targetOwnerId = targetUser?.id ?? interaction.user.id;
    if (targetOwnerId === interaction.user.id) return targetOwnerId;

    const member = interaction.member as GuildMember | null;
    if (!PermissionsUtil.hasRole(member ?? undefined, "organiserRole")) {
      await this.reply(
        interaction,
        "Only organisers can target another user's temporary VC."
      );
      return null;
    }
    return targetOwnerId;
  }

  private async resolveUsers(input: string): Promise<ResolvedUsers> {
    const userIds: string[] = [];
    const unresolved: string[] = [];
    const tokens = input
      .split(/\s+/)
      .map((token) => token.trim())
      .filter(Boolean);

    for (const token of tokens) {
      const mentionMatch = token.match(/^<@!?(\d{17,19})>$/);
      const directId = mentionMatch?.[1] ?? token;
      if (DiscordUtil.isValidSnowflake(directId)) {
        userIds.push(directId);
        continue;
      }

      const player = await PrismaUtils.findPlayer(token);
      if (player?.discordSnowflake) {
        userIds.push(player.discordSnowflake);
      } else {
        unresolved.push(token);
      }
    }

    return { userIds: Array.from(new Set(userIds)), unresolved };
  }

  private formatBulkResult(action: string, resolved: ResolvedUsers): string {
    const lines: string[] = [];
    if (resolved.userIds.length > 0) {
      lines.push(
        `${action}: ${resolved.userIds.map((id) => `<@${id}>`).join(", ")}`
      );
    }
    if (resolved.unresolved.length > 0) {
      lines.push(
        `Not confirmed: ${resolved.unresolved.map(escapeText).join(", ")}`
      );
    }
    return lines.length > 0 ? lines.join("\n") : "No users were resolved.";
  }

  private discordTimestamp(date: Date): string {
    return `<t:${Math.floor(date.getTime() / 1000)}:R>`;
  }

  private async reply(
    interaction: ChatInputCommandInteraction,
    content: string
  ) {
    const payload = { content, allowedMentions: { parse: [] as never[] } };
    if (interaction.deferred || interaction.replied)
      await interaction.editReply(payload);
    else await interaction.reply(payload);
  }
}
