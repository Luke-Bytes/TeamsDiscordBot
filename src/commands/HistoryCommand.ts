import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Message,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import type { Player } from "@prisma/client";
import { isBotDirectMessage } from "./CommandContexts";
import { Command } from "./CommandInterface";
import { Channels } from "../Channels";
import { prismaClient } from "../database/prismaClient";
import { SeasonService } from "../database/SeasonService";
import { PrismaUtils } from "../util/PrismaUtils";
import { discordErrorCode, isUnknownMessage } from "../util/DiscordFailures";
import { loadMatchHistory } from "../logic/matchHistory/MatchHistory";
import {
  HISTORY_BUTTONS,
  HistoryView,
  historyPage,
} from "../logic/matchHistory/MatchHistoryPresentation";

const MAX_SESSIONS = 100;
const BOT_TTL = 30 * 60_000;
const OTHER_TTL = 120_000;
const NAVIGATION_INTERVAL = 500;

type Session = {
  owner: string;
  view: HistoryView;
  message: Message;
  page: number;
  busy: boolean;
  lastNavigation: number;
  expiresAt: number;
  deleteOnExpiry: boolean;
  timer?: ReturnType<typeof setTimeout>;
  privateCleanup?: () => Promise<unknown>;
};

export default class HistoryCommand implements Command {
  readonly name = "history";
  readonly description =
    "Browse completed matches for yourself or another player";
  readonly buttonIds: string[] = [...HISTORY_BUTTONS];
  readonly data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description)
    .addStringOption((option) =>
      option
        .setName("player")
        .setDescription("Minecraft IGN or Discord user (default: yourself)")
    )
    .addIntegerOption((option) =>
      option
        .setName("season")
        .setDescription("Season number (default: current season)")
        .setMinValue(1)
    );

  private readonly sessions = new Map<string, Session>();

  removeMessageSession(messageId: string): void {
    const session = this.sessions.get(messageId);
    if (!session) return;
    clearTimeout(session.timer);
    this.sessions.delete(messageId);
  }

  private isCurrent(session: Session): boolean {
    return (
      this.sessions.get(session.message.id) === session &&
      session.expiresAt > Date.now()
    );
  }

  private async clearControls(session: Session): Promise<void> {
    try {
      if (session.privateCleanup) await session.privateCleanup();
      else await session.message.edit({ components: [] });
    } catch (error) {
      if (!isUnknownMessage(error))
        console.warn(
          `History control cleanup failed code=${discordErrorCode(error) ?? "other"}`
        );
    }
  }

  private scheduleExpiry(session: Session): void {
    clearTimeout(session.timer);
    const ttl = session.privateCleanup
      ? 10 * 60_000
      : session.deleteOnExpiry
        ? OTHER_TTL
        : BOT_TTL;
    session.expiresAt = Date.now() + ttl;
    session.timer = setTimeout(async () => {
      if (this.sessions.get(session.message.id) !== session) return;
      this.removeMessageSession(session.message.id);
      if (!session.deleteOnExpiry) {
        await this.clearControls(session);
        return;
      }
      try {
        await session.message.delete();
      } catch (error) {
        if (!isUnknownMessage(error)) {
          console.warn(
            `History deletion failed code=${discordErrorCode(error) ?? "other"}`
          );
          await this.clearControls(session);
        }
      }
    }, ttl);
    session.timer.unref?.();
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.open(
      interaction,
      interaction.options.getString("player") ?? interaction.user.id,
      interaction.options.getInteger("season")
    );
  }

  async open(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    target: string | Player,
    number: number | null,
    privateView = false
  ): Promise<void> {
    if (!interaction.deferred)
      await interaction.deferReply(
        privateView ? { flags: MessageFlags.Ephemeral } : {}
      );
    let session: Session | undefined;
    try {
      if (this.sessions.size >= MAX_SESSIONS) {
        await interaction.editReply(
          "Match history is busy right now. Please try again shortly."
        );
        return;
      }
      const player =
        typeof target === "string"
          ? await PrismaUtils.findPlayer(target)
          : target;
      if (!player) {
        await interaction.editReply(
          target === interaction.user.id
            ? "You don't have a linked Friendly Wars player record yet."
            : "Player not found. Check their Minecraft IGN or Discord user."
        );
        return;
      }
      if (number !== null && number < 1) {
        await interaction.editReply("Please choose a valid season number.");
        return;
      }
      const season =
        number === null
          ? await SeasonService.getActiveSeason()
          : await prismaClient.season.findUnique({ where: { number } });
      if (!season) {
        await interaction.editReply(
          number === null
            ? "There is no active season right now. You can choose a previous season."
            : `Season ${number} was not found.`
        );
        return;
      }
      const history = await loadMatchHistory(player.id, season.id, season.type);
      if (!history.matches.length) {
        await interaction.editReply(
          `No completed matches for this player in Season ${season.number}.`
        );
        return;
      }
      const own = player.discordSnowflake === interaction.user.id;
      const avatar = own
        ? interaction.user.displayAvatarURL()
        : interaction.client.users.cache
            .get(player.discordSnowflake)
            ?.displayAvatarURL();
      const view = {
        history,
        ign: player.latestIGN ?? history.matches[0].ign ?? "Unknown player",
        season: season.number,
        own,
        avatar,
      };
      const message = await interaction.fetchReply();
      if (this.sessions.size >= MAX_SESSIONS) {
        await interaction.editReply(
          "Match history is busy right now. Please try again shortly."
        );
        return;
      }
      session = {
        owner: interaction.user.id,
        view,
        message,
        page: 0,
        busy: true,
        lastNavigation: -Infinity,
        expiresAt: Infinity,
        privateCleanup: privateView
          ? () => interaction.editReply({ components: [] })
          : undefined,
        deleteOnExpiry:
          !privateView &&
          !isBotDirectMessage(interaction) &&
          interaction.channelId !== Channels.botCommands?.id,
      };
      this.sessions.set(message.id, session);
      session.message = await interaction.editReply(historyPage(view, 0));
      if (this.sessions.get(message.id) !== session) return;
      this.scheduleExpiry(session);
      session.busy = false;
    } catch (error) {
      if (session) this.removeMessageSession(session.message.id);
      console.warn(
        `History request failed code=${discordErrorCode(error) ?? "other"}`
      );
      if (!isUnknownMessage(error)) {
        try {
          await interaction.editReply({
            content:
              "Couldn't load match history right now. Please try again later.",
            embeds: [],
            components: [],
          });
        } catch (replyError) {
          console.warn(
            `History reply failed code=${discordErrorCode(replyError) ?? "other"}`
          );
        }
      }
    }
  }

  isOwnedNavigation(interaction: ButtonInteraction): boolean {
    if (!this.buttonIds.includes(interaction.customId)) return false;
    const session = this.sessions.get(interaction.message.id);
    return (
      !!session &&
      this.isCurrent(session) &&
      session.owner === interaction.user.id
    );
  }

  private async notify(
    interaction: ButtonInteraction,
    content: string
  ): Promise<void> {
    try {
      const response = { content, flags: MessageFlags.Ephemeral as const };
      if (interaction.deferred || interaction.replied)
        await interaction.followUp(response);
      else await interaction.reply(response);
    } catch (error) {
      console.warn(
        `History navigation reply failed code=${discordErrorCode(error) ?? "other"}`
      );
    }
  }

  async handleButtonPress(interaction: ButtonInteraction): Promise<void> {
    const session = this.sessions.get(interaction.message.id);
    if (
      !session ||
      !this.isCurrent(session) ||
      !this.buttonIds.includes(interaction.customId)
    ) {
      await this.notify(
        interaction,
        "This history menu has expired. Use /history to open another."
      );
      return;
    }
    if (session.owner !== interaction.user.id) {
      await this.notify(
        interaction,
        "This history menu belongs to someone else. Use /history to open yours."
      );
      return;
    }
    const now = Date.now();
    if (session.busy || now - session.lastNavigation < NAVIGATION_INTERVAL) {
      try {
        await interaction.deferUpdate();
      } catch (error) {
        console.warn(
          `History acknowledgement failed code=${discordErrorCode(error) ?? "other"}`
        );
      }
      return;
    }
    const last = session.view.history.matches.length - 1;
    const page =
      interaction.customId === "history_latest"
        ? 0
        : interaction.customId === "history_newer"
          ? Math.max(0, session.page - 1)
          : interaction.customId === "history_older"
            ? Math.min(last, session.page + 1)
            : last;
    session.busy = true;
    session.lastNavigation = now;
    try {
      // A single update acknowledges and edits this exact message. Never route
      // failures after acknowledgement through the generic public reply handler.
      await interaction.update(historyPage(session.view, page));
      if (this.isCurrent(session)) {
        session.page = page;
        if (session.privateCleanup)
          session.privateCleanup = () =>
            interaction.editReply({ components: [] });
        if (!session.deleteOnExpiry) this.scheduleExpiry(session);
      } else {
        // An expiry or deletion may have raced with the in-flight update.
        await this.clearControls(session);
      }
    } catch (error) {
      if (isUnknownMessage(error))
        this.removeMessageSession(interaction.message.id);
      console.warn(
        `History navigation failed code=${discordErrorCode(error) ?? "other"}`
      );
      await this.notify(
        interaction,
        "Couldn't update match history. Please try again."
      );
    } finally {
      session.busy = false;
    }
  }
}
