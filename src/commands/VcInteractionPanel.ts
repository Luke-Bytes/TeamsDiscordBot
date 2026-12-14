import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  EmbedBuilder,
  Guild,
  InteractionEditReplyOptions,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  UserSelectMenuInteraction,
} from "discord.js";
import {
  TempVoiceChannelManager,
  TemporaryVoiceChannelRecord,
} from "../logic/TempVoiceChannelManager";
import {
  parseInteractionId,
  replyStaleControl,
} from "../util/InteractionRoutes";
import {
  InteractionOwner,
  OwnedInteractionSessions,
} from "../util/OwnedInteractionSessions";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { normalizeVcName, vcCreationError } from "./VcCreation";

export const VC_NAMESPACE = "ux:vc:" as const;
type Control =
  | ButtonInteraction
  | ModalSubmitInteraction
  | UserSelectMenuInteraction;
type Entry = ChatInputCommandInteraction | Control;
type Target =
  | { kind: "create" }
  | { kind: "create-modal"; private: boolean; parentToken: string }
  | { kind: "limit"; channelId: string; parentToken: string }
  | { kind: "panel" | "delete"; channelId: string };

const navigation = ["public", "private", "limit", "delete", "cancel"];
const safe = { allowedMentions: { parse: [] as never[] } };

function owner(interaction: Entry): InteractionOwner | undefined {
  if (
    !interaction.guild ||
    !interaction.channelId ||
    !PermissionsUtil.isChannel(
      { channelId: interaction.channelId },
      "botCommands"
    )
  )
    return;
  return {
    userId: interaction.user.id,
    guildId: interaction.guild.id,
    channelId: interaction.channelId,
  };
}

function button(
  action: string,
  token: string,
  label: string,
  style = ButtonStyle.Secondary
) {
  return new ButtonBuilder()
    .setCustomId(`${VC_NAMESPACE}${action}:${token}`)
    .setLabel(label)
    .setStyle(style);
}

function field(id: string, label: string, maxLength: number, required = true) {
  return new ActionRowBuilder<TextInputBuilder>().addComponents(
    new TextInputBuilder()
      .setCustomId(id)
      .setLabel(label)
      .setStyle(TextInputStyle.Short)
      .setMaxLength(maxLength)
      .setRequired(required)
  );
}

function optionalInteger(value: string): number | null {
  return value.trim() === ""
    ? null
    : /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : NaN;
}

export class VcInteractionPanel {
  private readonly sessions = new OwnedInteractionSessions<Target>();

  constructor(private readonly manager: TempVoiceChannelManager) {}

  public isOwnedNavigation(interaction: ButtonInteraction): boolean {
    const actor = owner(interaction);
    const route = parseInteractionId(interaction.customId, VC_NAMESPACE);
    if (!actor || !route) return false;
    const target = this.sessions.get(route.token, actor);
    return (
      !!target &&
      ((target.kind === "create" &&
        ["public", "private"].includes(route.action)) ||
        (target.kind === "panel" &&
          ["limit", "delete"].includes(route.action)) ||
        (target.kind === "delete" && route.action === "cancel"))
    );
  }

  public async open(interaction: ChatInputCommandInteraction): Promise<void> {
    const actor = owner(interaction);
    if (!actor) {
      await replyStaleControl(interaction);
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const record = await this.manager.findByOwner(actor.guildId, actor.userId);
    await interaction.editReply(
      await this.payload(actor, interaction.guild!, record)
    );
  }

  public async payload(
    actor: InteractionOwner,
    guild: Guild,
    record: TemporaryVoiceChannelRecord | null,
    content = ""
  ): Promise<InteractionEditReplyOptions> {
    if (!record) {
      const token = this.sessions.create(actor, { kind: "create" });
      return {
        ...safe,
        content,
        embeds: [
          new EmbedBuilder()
            .setColor(0x5865f2)
            .setTitle("Create a temporary voice channel")
            .setDescription(
              "Choose who can join initially. You can invite users, change the limit or lock the channel later. Channels expire after 12 hours."
            ),
        ],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            button("public", token, "Open channel", ButtonStyle.Primary),
            button("private", token, "Invite only")
          ),
        ],
      };
    }
    if (
      record.ownerId !== actor.userId ||
      record.guildId !== actor.guildId ||
      guild.id !== actor.guildId
    )
      throw new Error("Temporary voice panel target mismatch");
    const token = this.sessions.create(actor, {
      kind: "panel",
      channelId: record.channelId,
    });
    let available = false;
    let missing = false;
    let limit = "Unavailable";
    try {
      const channel = await this.manager.getVoiceChannel(guild, record);
      if (channel) {
        available = true;
        limit = channel.userLimit ? String(channel.userLimit) : "Unlimited";
      } else {
        missing = true;
      }
    } catch {
      /* An unverifiable resource must not be treated as deleted. */
    }
    const active = record.expiresAt.getTime() > Date.now();
    const embed = new EmbedBuilder()
      .setColor(available && active ? 0x5865f2 : 0xffa500)
      .setTitle("Your temporary voice channel")
      .setDescription(
        available
          ? `Join <#${record.channelId}> to enter your channel.`
          : missing
            ? "Discord no longer has this channel. Delete the saved entry to create a new one."
            : "The saved channel could not be verified. Refresh or ask an organiser for help."
      )
      .addFields(
        { name: "Channel", value: `<#${record.channelId}>`, inline: true },
        { name: "Owner", value: `<@${record.ownerId}>`, inline: true },
        {
          name: "Access",
          value: record.locked ? "Invite only (saved)" : "Open (saved)",
          inline: true,
        },
        { name: "User limit", value: limit, inline: true },
        {
          name: "Invited users",
          value: String(record.invitedUserIds.length),
          inline: true,
        },
        {
          name: "Expires",
          value: `<t:${Math.floor(record.expiresAt.getTime() / 1000)}:R>`,
          inline: true,
        },
        {
          name: "Resource",
          value: !active
            ? "Expired"
            : available
              ? "Available"
              : missing
                ? "Missing (verified)"
                : "Unavailable / unverified",
        }
      );
    const actions = new ActionRowBuilder<ButtonBuilder>().addComponents(
      button(
        record.locked ? "unlock" : "lock",
        token,
        record.locked ? "Unlock" : "Lock"
      ).setDisabled(!available || !active),
      button("limit", token, "Change limit").setDisabled(!available || !active),
      button("refresh", token, "Refresh"),
      button("delete", token, "Delete", ButtonStyle.Danger)
    );
    const components = [
      actions,
      ...(!available || !active
        ? []
        : [
            new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
              new UserSelectMenuBuilder()
                .setCustomId(`${VC_NAMESPACE}invite:${token}`)
                .setPlaceholder("Invite server members")
                .setMinValues(1)
                .setMaxValues(10)
            ),
            new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
              new UserSelectMenuBuilder()
                .setCustomId(`${VC_NAMESPACE}remove:${token}`)
                .setPlaceholder("Remove access / disconnect")
                .setMinValues(1)
                .setMaxValues(10)
            ),
          ]),
    ];
    return { ...safe, content, embeds: [embed], components };
  }

  public async handle(interaction: Control): Promise<void> {
    const actor = owner(interaction);
    const route = parseInteractionId(interaction.customId, VC_NAMESPACE);
    if (!actor || !route) {
      await replyStaleControl(interaction);
      return;
    }
    const target = this.sessions.get(route.token, actor);
    if (!target) {
      await replyStaleControl(interaction);
      return;
    }
    const { action, token } = route;
    const guild = interaction.guild!;

    if (interaction.isButton() && navigation.includes(action)) {
      if (!this.sessions.allowNavigation(token, actor)) {
        await interaction.reply({
          ...safe,
          flags: MessageFlags.Ephemeral,
          content: "Please give the panel a moment, then try again.",
        });
        return;
      }
      if (
        target.kind === "create" &&
        (action === "public" || action === "private")
      ) {
        const next = this.sessions.create(actor, {
          kind: "create-modal",
          private: action === "private",
          parentToken: token,
        });
        await interaction.showModal(
          new ModalBuilder()
            .setCustomId(`${VC_NAMESPACE}create:${next}`)
            .setTitle("Create temporary voice channel")
            .addComponents(
              field("name", "Channel name", 100),
              field("limit", "User limit (0 = unlimited)", 2, false),
              field("auto-lock", "Auto-lock after minutes (optional)", 3, false)
            )
        );
        return;
      }
      if (target.kind === "panel" && action === "limit") {
        const next = this.sessions.create(actor, {
          kind: "limit",
          channelId: target.channelId,
          parentToken: token,
        });
        await interaction.showModal(
          new ModalBuilder()
            .setCustomId(`${VC_NAMESPACE}set-limit:${next}`)
            .setTitle("Change user limit")
            .addComponents(field("limit", "User limit (0 = unlimited)", 2))
        );
        return;
      }
      if (target.kind === "panel" && action === "delete") {
        this.sessions.consume(token, actor);
        const next = this.sessions.create(actor, {
          kind: "delete",
          channelId: target.channelId,
        });
        await interaction.update({
          ...safe,
          content: `Delete <#${target.channelId}>? Everyone will lose access. This cannot be undone.`,
          embeds: [],
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              button(
                "confirm-delete",
                next,
                "Delete channel",
                ButtonStyle.Danger
              ),
              button("cancel", next, "Cancel")
            ),
          ],
        });
        return;
      }
    }

    if (
      interaction.isModalSubmit() &&
      action === "create" &&
      target.kind === "create-modal"
    ) {
      const name = normalizeVcName(
        interaction.fields.getTextInputValue("name")
      );
      const limit = optionalInteger(
        interaction.fields.getTextInputValue("limit")
      );
      const autoLock = optionalInteger(
        interaction.fields.getTextInputValue("auto-lock")
      );
      const error = vcCreationError(name, limit, autoLock);
      if (!this.sessions.consume(target.parentToken, actor)) {
        await replyStaleControl(interaction);
        return;
      }
      this.sessions.consume(token, actor);
      if (interaction.isFromMessage()) await interaction.deferUpdate();
      else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (error) {
        await interaction.editReply(
          await this.payload(actor, guild, null, error)
        );
        return;
      }
      const result = await this.manager.create({
        guild,
        ownerId: actor.userId,
        name,
        userLimit: limit,
        autoLockMinutes: autoLock,
        private: target.private,
      });
      if (!result.ok && result.reason !== "exists") {
        await interaction.editReply({
          content:
            result.reason === "missing_category"
              ? "Temporary voice channels are not configured yet."
              : "Your room creation could not be verified. Contact an organiser to review it before creating another room.",
          embeds: [],
          components: [],
        });
        return;
      }
      await interaction.editReply(
        await this.payload(
          actor,
          guild,
          result.record,
          result.ok
            ? "Channel created."
            : "You already own a temporary channel."
        )
      );
      return;
    }

    const panelButton =
      interaction.isButton() &&
      target.kind === "panel" &&
      ["lock", "unlock", "refresh"].includes(action);
    const confirm =
      interaction.isButton() &&
      target.kind === "delete" &&
      ["confirm-delete", "cancel"].includes(action);
    const selection =
      interaction.isUserSelectMenu() &&
      target.kind === "panel" &&
      ["invite", "remove"].includes(action);
    const limitModal =
      interaction.isModalSubmit() &&
      target.kind === "limit" &&
      action === "set-limit";
    if (
      (!panelButton && !confirm && !selection && !limitModal) ||
      !("channelId" in target)
    ) {
      await replyStaleControl(interaction);
      return;
    }
    // Consume synchronously, before any await; duplicate/stale controls cannot mutate.
    if (
      target.kind === "limit" &&
      !this.sessions.consume(target.parentToken, actor)
    ) {
      await replyStaleControl(interaction);
      return;
    }
    this.sessions.consume(token, actor);
    if (interaction.isModalSubmit() && !interaction.isFromMessage())
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    else await interaction.deferUpdate();
    const record = await this.manager.findExact(
      actor.guildId,
      target.channelId
    );
    if (!record || record.ownerId !== actor.userId) {
      await interaction.editReply({
        ...safe,
        content:
          "That channel no longer belongs to you or has been deleted. Use /vc manage to reopen.",
        components: [],
        embeds: [],
      });
      return;
    }
    let message = "";
    if (action === "confirm-delete") {
      const deleted = await this.manager.deleteExact(record, guild);
      await interaction.editReply({
        ...safe,
        content: deleted
          ? "Temporary voice channel deleted."
          : "That channel is no longer available.",
        embeds: [],
        components: [],
      });
      return;
    }
    if (action === "lock" || action === "unlock") {
      if (action === "lock") await this.manager.lock(record, guild);
      else await this.manager.unlock(record, guild);
      message = action === "lock" ? "Channel locked." : "Channel unlocked.";
    } else if (interaction.isModalSubmit() && action === "set-limit") {
      const limit = optionalInteger(
        interaction.fields.getTextInputValue("limit")
      );
      if (limit === null || !Number.isInteger(limit) || limit < 0 || limit > 99)
        message = "Enter a whole user limit from 0 to 99.";
      else {
        await this.manager.setUserLimit(record, guild, limit);
        message = "User limit updated.";
      }
    } else if (interaction.isUserSelectMenu() && selection) {
      const eligible = [...new Set(interaction.values)];
      if (eligible.length < 1 || eligible.length > 10) {
        await interaction.editReply(
          await this.payload(
            actor,
            guild,
            record,
            "Choose between 1 and 10 users."
          )
        );
        return;
      }
      if (action === "invite") {
        const result = await this.manager.addUsers(record, guild, eligible);
        message = [
          `Invited: ${result.added.length}.`,
          result.failed.length
            ? `Not confirmed: ${result.failed.map((id) => `<@${id}>`).join(", ")}.`
            : "",
        ]
          .filter(Boolean)
          .join("\n");
      } else {
        const result = await this.manager.removeUsers(record, guild, eligible);
        message = [
          `Access removed: ${result.removed.length}. Disconnected: ${result.disconnected.length}.`,
          result.failed.length
            ? `Access changes not confirmed: ${result.failed.map((id) => `<@${id}>`).join(", ")}.`
            : "",
          result.disconnectUnverified.length
            ? `Disconnects unverified: ${result.disconnectUnverified.map((id) => `<@${id}>`).join(", ")}.`
            : "",
        ]
          .filter(Boolean)
          .join("\n");
      }
    }
    const latest = await this.manager.findExact(
      actor.guildId,
      target.channelId
    );
    if (!latest || latest.ownerId !== actor.userId) {
      await interaction.editReply({
        ...safe,
        content: [
          message,
          "That channel is no longer available. Use /vc manage to reopen.",
        ]
          .filter(Boolean)
          .join("\n"),
        components: [],
        embeds: [],
      });
      return;
    }
    await interaction.editReply(
      await this.payload(actor, guild, latest, message)
    );
  }
}
