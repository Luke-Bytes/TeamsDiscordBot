import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import type { Player } from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { PrismaUtils } from "../util/PrismaUtils";
import {
  OwnedInteractionSessions,
  InteractionOwner,
} from "../util/OwnedInteractionSessions";
import {
  parseInteractionId,
  replyStaleControl,
} from "../util/InteractionRoutes";
import { escapeText, escapeIgn, formatTimestamp } from "../util/Utils";
import {
  addPunishment,
  removePunishment,
  expungePunishment,
  computePunishmentExpiry,
  PunishmentChanged,
  PunishmentRecord,
  samePunishment,
} from "../logic/PunishmentOperations";

const namespace = "ux:mod:" as const;
const actions = [
  "punishments",
  "add",
  "remove",
  "previous",
  "next",
  "confirm",
  "cancel",
] as const;
const pageSize = 25;
type Target = Pick<Player, "id" | "discordSnowflake">;
type Choice =
  | { kind: "add"; reason: string; expiry: Date }
  | { kind: "remove" }
  | { kind: "expunge"; index: number };
type Review = { kind: "review"; target: Target; messageId: string };
type Panel = {
  kind: "panel";
  target: Target;
  messageId: string;
  record: PunishmentRecord | null;
  page: number;
  busy: boolean;
};
type Confirmation = {
  kind: "confirmation";
  target: Target;
  messageId: string;
  record: PunishmentRecord | null;
  choice: Choice;
};
type Form = { kind: "form"; messageId: string; panel: Panel };
type State = Review | Panel | Confirmation | Form;
type Control =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | ModalSubmitInteraction;

function owner(i: {
  user: { id: string };
  guildId: string | null;
  channelId: string | null;
}): InteractionOwner {
  return {
    userId: i.user.id,
    guildId: i.guildId ?? "",
    channelId: i.channelId ?? "",
  };
}

export class ModerationPunishmentPanel {
  readonly buttonIds = actions.map((action) => namespace + action + ":");
  readonly selectMenuIds = [namespace + "entry:"];
  readonly modalIds = [namespace + "add-form:"];
  private readonly sessions = new OwnedInteractionSessions<State>(
    10 * 60_000,
    256
  );

  entry(i: Parameters<typeof owner>[0], player: Player, messageId: string) {
    const token = this.sessions.create(owner(i), {
      kind: "review",
      target: { id: player.id, discordSnowflake: player.discordSnowflake },
      messageId,
    });
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      this.button("punishments", token, "Manage punishments")
    );
  }

  private button(
    action: (typeof actions)[number],
    token: string,
    label: string,
    disabled = false,
    style = ButtonStyle.Secondary
  ) {
    return new ButtonBuilder()
      .setCustomId(namespace + action + ":" + token)
      .setLabel(label)
      .setDisabled(disabled)
      .setStyle(style);
  }

  private async authorised(i: Control) {
    if (!i.guildId || !i.guild) return false;
    const member = await i.guild.members
      .fetch({ user: i.user.id, force: true })
      .catch(() => undefined);
    return PermissionsUtil.hasRole(member, "organiserRole");
  }

  private async authorisedTarget(i: Control, target: Target) {
    if (!(await this.authorised(i))) return null;
    const player = await prismaClient.player.findUnique({
      where: { id: target.id, discordSnowflake: target.discordSnowflake },
    });
    return player && (await this.authorised(i)) ? player : null;
  }

  private async record(target: Target) {
    const rows = await prismaClient.playerPunishment.findMany({
      where: { playerId: target.id },
      take: 2,
    });
    if (rows.length > 1)
      throw new PunishmentChanged(
        "Multiple punishment records require manual review."
      );
    return rows[0] ?? null;
  }

  private async deny(
    i: Control,
    content = "This review is unavailable. Reopen /modcheck with current organiser permissions."
  ) {
    const payload = { content, allowedMentions: { parse: [] as [] } };
    if (i.deferred || i.replied)
      await i.followUp({ ...payload, flags: MessageFlags.Ephemeral });
    else await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }

  private render(token: string, panel: Panel, player: Player) {
    const { record } = panel;
    const active =
      !!record?.punishmentExpiry &&
      record.punishmentExpiry.getTime() > Date.now();
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("Punishment management")
      .setDescription(
        `**${escapeIgn(player.latestIGN ?? "Linked player")}**\n${active && record?.punishmentExpiry ? "Active until " + formatTimestamp(record.punishmentExpiry) : "No active timed punishment."}\n${record?.reasons.length ?? 0} history entries. Select an entry to review expungement.`
      )
      .setFooter({
        text: "Changes require confirmation. Reopen the review after a change.",
      });
    const components: (
      | ActionRowBuilder<ButtonBuilder>
      | ActionRowBuilder<StringSelectMenuBuilder>
    )[] = [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        this.button("add", token, "Add punishment"),
        this.button("remove", token, "End active punishment", !active)
      ),
    ];
    const start = panel.page * pageSize;
    const entries = record?.reasons.slice(start, start + pageSize) ?? [];
    if (entries.length) {
      components.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(namespace + "entry:" + token)
            .setPlaceholder("Choose history entry to expunge")
            .addOptions(
              entries.map((reason, index) => ({
                label: `${start + index + 1}. ${reason}`.slice(0, 100),
                description:
                  record?.punishmentDates[
                    start + index
                  ]?.toLocaleDateString() ?? "Unknown date",
                value: String(start + index),
              }))
            )
        )
      );
    }
    if ((record?.reasons.length ?? 0) > pageSize)
      components.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          this.button("previous", token, "Previous entries", panel.page === 0),
          this.button(
            "next",
            token,
            "Next entries",
            start + pageSize >= (record?.reasons.length ?? 0)
          )
        )
      );
    return {
      embeds: [embed],
      components,
      allowedMentions: { parse: [] as [] },
    };
  }

  private async preview(
    i: Control,
    panel: Panel,
    choice: Choice,
    player: Player
  ) {
    if (!i.deferred) await i.deferReply({ flags: MessageFlags.Ephemeral });
    const current = await this.record(panel.target);
    if (!samePunishment(current, panel.record)) {
      await i.editReply(
        "Punishment history changed. Reopen the review before making changes."
      );
      return;
    }
    const state: Confirmation = {
      kind: "confirmation",
      target: panel.target,
      record: current,
      choice,
      messageId: (await i.fetchReply()).id,
    };
    const token = this.sessions.create(owner(i), state);
    const detail =
      choice.kind === "add"
        ? `Add punishment until ${formatTimestamp(choice.expiry)}.\nReason: ${escapeText(choice.reason)}`
        : choice.kind === "remove"
          ? "End the currently active punishment. The history will be retained."
          : `Expunge entry ${choice.index + 1}: ${escapeText(current?.reasons[choice.index] ?? "").slice(0, 1400)}\n${current?.punishmentDates[choice.index] ? formatTimestamp(current.punishmentDates[choice.index]) : "Unknown date"}${choice.index === (current?.reasons.length ?? 0) - 1 ? "\nThis also clears the latest punishment expiry." : ""}`;
    await i.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(0xffa500)
          .setTitle("Confirm punishment change")
          .setDescription(
            `Target: **${escapeIgn(player.latestIGN ?? "Linked player")}** (<@${player.discordSnowflake}>)\n\n${detail}`
          ),
      ],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          this.button(
            "confirm",
            token,
            "Confirm change",
            false,
            ButtonStyle.Danger
          ),
          this.button("cancel", token, "Cancel")
        ),
      ],
      allowedMentions: { parse: [] },
    });
  }

  private async apply(i: ButtonInteraction, state: Confirmation) {
    await i.deferUpdate();
    const guard = async (current: PunishmentRecord | null) =>
      samePunishment(current, state.record) &&
      samePunishment(await this.record(state.target), state.record) &&
      !!(await this.authorisedTarget(i, state.target)) &&
      (state.choice.kind === "add"
        ? state.choice.expiry.getTime() > Date.now()
        : state.choice.kind === "remove"
          ? (current?.punishmentExpiry?.getTime() ?? 0) > Date.now()
          : true);
    try {
      const { choice, target } = state;
      if (!(await this.authorisedTarget(i, target)))
        throw new PunishmentChanged();
      if (choice.kind === "add") {
        if (choice.expiry.getTime() <= Date.now())
          throw new PunishmentChanged();
        await addPunishment(
          target.id,
          choice.reason,
          new Date(),
          choice.expiry,
          guard
        );
      } else if (choice.kind === "remove") {
        if (
          !state.record?.punishmentExpiry ||
          state.record.punishmentExpiry.getTime() <= Date.now()
        )
          throw new PunishmentChanged();
        await removePunishment(target.id, guard);
      } else {
        await PrismaUtils.withPunishmentAdmission(target.id, async () => {
          const current = await this.record(target);
          if (!current || !(await guard(current)))
            throw new PunishmentChanged();
          await expungePunishment(current, choice.index);
        });
      }
    } catch (error) {
      const changed =
        error instanceof PunishmentChanged ||
        (error as { code?: string })?.code === "P2025";
      await i.editReply({
        content: changed
          ? "Permissions, identity or punishment state changed. No confirmed change; reopen /modcheck."
          : "The outcome could not be verified. Review the punishment record before retrying.",
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    // Persistence succeeded. A later response failure is not a failed write.
    try {
      await i.editReply({
        content:
          "Punishment change saved. Reopen /modcheck to review the latest state.",
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
    } catch {
      await this.deny(
        i,
        "Punishment change saved, but the original response could not be updated. Reopen /modcheck to verify the latest state."
      );
    }
  }

  async handleButton(i: ButtonInteraction) {
    const parsed = parseInteractionId(i.customId, namespace);
    const binding = owner(i);
    const state = parsed && this.sessions.get(parsed.token, binding);
    if (!parsed || !state || state.messageId !== i.message.id) {
      await replyStaleControl(i);
      return;
    }
    if (state.kind === "confirmation") {
      if (parsed.action !== "confirm" && parsed.action !== "cancel") {
        await replyStaleControl(i);
        return;
      }
      if (!this.sessions.consume(parsed.token, binding)) {
        await replyStaleControl(i);
        return;
      }
      if (parsed.action === "cancel") {
        await i.update({
          content: "Punishment change cancelled.",
          embeds: [],
          components: [],
        });
        return;
      }
      await this.apply(i, state);
      return;
    }
    if (!this.sessions.allowNavigation(parsed.token, binding)) {
      await this.deny(i, "Please wait before another action.");
      return;
    }
    if (state.kind === "review" && parsed.action === "punishments") {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const player = await this.authorisedTarget(i, state.target);
      if (!player) {
        await i.editReply("Permissions or identity changed. Reopen /modcheck.");
        return;
      }
      try {
        const record = await this.record(state.target);
        const panel: Panel = {
          kind: "panel",
          target: state.target,
          record,
          page: 0,
          busy: false,
          messageId: (await i.fetchReply()).id,
        };
        const token = this.sessions.create(binding, panel);
        await i.editReply(this.render(token, panel, player));
      } catch {
        await i.editReply(
          "Punishment records could not be safely loaded. Review them before making changes."
        );
      }
      return;
    }
    if (state.kind !== "panel" || state.busy) {
      await replyStaleControl(i);
      return;
    }
    state.busy = true;
    try {
      const player = await this.authorisedTarget(i, state.target);
      if (!player) {
        await this.deny(i);
        return;
      }
      if (parsed.action === "add") {
        const formToken = this.sessions.create(binding, {
          kind: "form",
          messageId: state.messageId,
          panel: state,
        });
        const modal = new ModalBuilder()
          .setCustomId(namespace + "add-form:" + formToken)
          .setTitle("Add punishment")
          .addComponents(
            new ActionRowBuilder<TextInputBuilder>().addComponents(
              new TextInputBuilder()
                .setCustomId("reason")
                .setLabel("Reason")
                .setStyle(TextInputStyle.Paragraph)
                .setMaxLength(500)
                .setRequired(true)
            ),
            new ActionRowBuilder<TextInputBuilder>().addComponents(
              new TextInputBuilder()
                .setCustomId("duration")
                .setLabel("Duration (e.g. 2h or 7d)")
                .setStyle(TextInputStyle.Short)
                .setMaxLength(12)
                .setRequired(true)
            )
          );
        await i.showModal(modal);
      } else if (parsed.action === "remove") {
        if (
          !state.record?.punishmentExpiry ||
          state.record.punishmentExpiry.getTime() <= Date.now()
        ) {
          await this.deny(i, "No active punishment to end.");
          return;
        }
        await this.preview(i, state, { kind: "remove" }, player);
      } else if (parsed.action === "next" || parsed.action === "previous") {
        const page = Math.max(
          0,
          state.page + (parsed.action === "next" ? 1 : -1)
        );
        if (page * pageSize < (state.record?.reasons.length ?? 0))
          state.page = page;
        await i.update(this.render(parsed.token, state, player));
      } else await replyStaleControl(i);
    } finally {
      state.busy = false;
    }
  }

  async handleSelect(i: StringSelectMenuInteraction) {
    const parsed = parseInteractionId(i.customId, namespace);
    const state = parsed && this.sessions.get(parsed.token, owner(i));
    const index = Number(i.values[0]);
    if (
      !parsed ||
      parsed.action !== "entry" ||
      state?.kind !== "panel" ||
      state.messageId !== i.message.id ||
      i.values.length !== 1 ||
      !Number.isSafeInteger(index) ||
      index < state.page * pageSize ||
      index >= (state.page + 1) * pageSize ||
      !state.record?.reasons[index]
    ) {
      await replyStaleControl(i);
      return;
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const player = await this.authorisedTarget(i, state.target);
    if (!player) {
      await i.editReply("Permissions or identity changed. Reopen /modcheck.");
      return;
    }
    await this.preview(i, state, { kind: "expunge", index }, player);
  }

  async handleModal(i: ModalSubmitInteraction) {
    const parsed = parseInteractionId(i.customId, namespace);
    const state = parsed && this.sessions.get(parsed.token, owner(i));
    if (
      !parsed ||
      parsed.action !== "add-form" ||
      state?.kind !== "form" ||
      !i.isFromMessage() ||
      state.messageId !== i.message.id
    ) {
      await replyStaleControl(i);
      return;
    }
    if (!this.sessions.consume(parsed.token, owner(i))) {
      await replyStaleControl(i);
      return;
    }
    const reason = i.fields.getTextInputValue("reason").trim();
    const expiry = computePunishmentExpiry(
      i.fields.getTextInputValue("duration")
    );
    if (
      !reason ||
      reason.length > 500 ||
      !expiry ||
      expiry.getTime() <= Date.now()
    ) {
      await this.deny(
        i,
        "Enter a reason and a positive duration using s, m, h or d (for example, 7d)."
      );
      return;
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const player = await this.authorisedTarget(i, state.panel.target);
    if (!player) {
      await i.editReply("Permissions or identity changed. Reopen /modcheck.");
      return;
    }
    await this.preview(i, state.panel, { kind: "add", reason, expiry }, player);
  }
}
