import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
  SlashCommandSubcommandsOnlyBuilder,
} from "discord.js";
import { SeasonClosureReason, SeasonType } from "@prisma/client";
import { Command } from "./CommandInterface";
import { isBotDirectMessage } from "./CommandContexts";
import { prismaClient } from "../database/prismaClient";
import { SeasonService } from "../database/SeasonService";
import {
  SeasonActivation,
  SeasonActivationError,
} from "../database/SeasonActivation";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { DiscordUtil } from "../util/DiscordUtil";
import { Channels } from "../Channels";

type PendingOperation = (
  | { kind: "end"; userId: string; seasonId: string; nextType?: SeasonType }
  | { kind: "start"; userId: string; type: SeasonType; number?: number }
  | { kind: "activate"; userId: string; request: SeasonActivation }
) & { messageId?: string; expiresAt?: number };

const typeChoices = [
  { name: "Ranked", value: SeasonType.RANKED },
  { name: "Relaxed", value: SeasonType.RELAXED },
];

function parseRolloverDate(raw: string | null): Date | null | undefined {
  if (raw === null) return undefined;
  const value = raw.trim();
  if (value.toLowerCase() === "off") return null;
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(
      value
    )
  ) {
    throw new Error(
      "Use YYYY-MM-DD (midnight UTC), an ISO timestamp with a timezone, or off."
    );
  }
  const date = new Date(value);
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (
    !Number.isFinite(date.getTime()) ||
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== value.slice(0, 10)
  ) {
    throw new Error("The rollover date is not a valid calendar date.");
  }
  return date;
}

export default class SeasonCommand implements Command {
  public name = "season";
  public description = "View and manage seasons.";
  public data: SlashCommandSubcommandsOnlyBuilder;
  public buttonIds = ["season-confirm", "season-cancel"];
  private readonly pendingByMessage = new Map<string, PendingOperation>();
  private readonly pendingByUser = new Map<string, string>();

  constructor() {
    this.data = new SlashCommandBuilder()
      .setName(this.name)
      .setDescription(this.description)
      .addSubcommand((sub) =>
        sub
          .setName("view")
          .setDescription("View statistics for a season")
          .addIntegerOption((option) =>
            option
              .setName("number")
              .setDescription("Season number")
              .setMinValue(1)
          )
      )
      .addSubcommand((sub) =>
        sub.setName("status").setDescription("View rollover status")
      )
      .addSubcommand((sub) =>
        sub
          .setName("configure")
          .setDescription("Configure the active season")
          .addIntegerOption((option) =>
            option
              .setName("game-limit")
              .setDescription("Ranked game limit; Relaxed uses half; 0 clears")
              .setMinValue(0)
          )
          .addIntegerOption((option) =>
            option
              .setName("month-limit")
              .setDescription(
                "Ranked calendar months; Relaxed uses half; 0 clears"
              )
              .setMinValue(0)
          )
          .addStringOption((option) =>
            option
              .setName("end")
              .setDescription(
                "Current season deadline: YYYY-MM-DD (UTC), zoned ISO time, or off"
              )
          )
          .addStringOption((option) =>
            option
              .setName("start")
              .setDescription(
                "First rollover: YYYY-MM-DD (UTC), ISO timestamp with zone, or off"
              )
          )
          .addStringOption((option) =>
            option
              .setName("current-type")
              .setDescription("Current season type")
              .addChoices(...typeChoices)
          )
          .addStringOption((option) =>
            option
              .setName("next-type")
              .setDescription("One-time successor type")
              .addChoices(...typeChoices, {
                name: "Automatic alternation",
                value: "AUTO",
              })
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName("end")
          .setDescription("Close the active season")
          .addStringOption((option) =>
            option
              .setName("next-type")
              .setDescription("Successor type override")
              .addChoices(...typeChoices)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName("activate")
          .setDescription(
            "Restore the previous season if the current season is unused"
          )
          .addIntegerOption((option) =>
            option
              .setName("number")
              .setDescription("Previous season number to restore")
              .setMinValue(1)
              .setRequired(true)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName("start")
          .setDescription("Bootstrap a season when none is active")
          .addStringOption((option) =>
            option
              .setName("type")
              .setDescription("Season type")
              .addChoices(...typeChoices)
          )
          .addIntegerOption((option) =>
            option
              .setName("number")
              .setDescription("New, highest season number")
              .setMinValue(1)
          )
      );
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const subcommand = interaction.options.getSubcommand();
    if (subcommand === "view") return this.view(interaction);
    if (subcommand === "status") return this.status(interaction);

    if (!(await PermissionsUtil.isUserAuthorised(interaction))) return;
    try {
      if (subcommand === "configure") {
        const gameLimit = interaction.options.getInteger("game-limit");
        const monthLimit = interaction.options.getInteger("month-limit");
        const currentType = interaction.options.getString(
          "current-type"
        ) as SeasonType | null;
        const nextRaw = interaction.options.getString("next-type");
        const season = await SeasonService.configure({
          firstRolloverAt: parseRolloverDate(
            interaction.options.getString("start")
          ),
          scheduledEndAt: parseRolloverDate(
            interaction.options.getString("end")
          ),
          gameLimit: gameLimit === null ? undefined : gameLimit || null,
          monthLimit: monthLimit === null ? undefined : monthLimit || null,
          currentType: currentType ?? undefined,
          nextTypeOverride:
            nextRaw === null
              ? undefined
              : nextRaw === "AUTO"
                ? null
                : (nextRaw as SeasonType),
        });
        await interaction.reply({
          content: `Season ${season.number} configuration saved.${season.firstRolloverAt ? ` First rollover scheduled for <t:${Math.floor(season.firstRolloverAt.getTime() / 1000)}:F>; game/month limits apply after that rollover.` : ""} ${season.scheduledEndAt ? `Current season ends by <t:${Math.floor(season.scheduledEndAt.getTime() / 1000)}:F>${season.gameLimit ? ", or when its game limit is reached" : ""}. ` : ""}Ranked limits apply in full; Relaxed uses half.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (subcommand === "activate") {
        const number = interaction.options.getInteger("number", true);
        const request = await SeasonService.previewActivation(number);
        return this.requestConfirmation(
          interaction,
          { kind: "activate", userId: interaction.user.id, request },
          `Restore Season ${number} and remove its unused successor? Automatic rollovers will be disabled. Existing titles and posted Discord announcements will remain; obsolete announcement retries will be cleared.`
        );
      }

      if (subcommand === "end") {
        const nextType = interaction.options.getString(
          "next-type"
        ) as SeasonType | null;
        const season = await SeasonService.requireActiveSeason();
        return this.requestConfirmation(
          interaction,
          {
            kind: "end",
            userId: interaction.user.id,
            seasonId: season.id,
            nextType: nextType ?? undefined,
          },
          `Close Season ${season.number}, publish its recap and titles, and activate its successor?`
        );
      }

      const type =
        (interaction.options.getString("type") as SeasonType | null) ??
        SeasonType.RANKED;
      const number = interaction.options.getInteger("number") ?? undefined;
      if (await SeasonService.getActiveSeason())
        throw new Error("An active season already exists.");
      return this.requestConfirmation(
        interaction,
        {
          kind: "start",
          userId: interaction.user.id,
          type,
          number,
        },
        `Start Season ${number ?? "(next number)"} as ${type.toLowerCase()}?`
      );
    } catch (error) {
      await interaction.reply({
        content:
          error instanceof Error ? error.message : "Season operation failed.",
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  private async requestConfirmation(
    interaction: ChatInputCommandInteraction,
    pending: PendingOperation,
    description: string
  ): Promise<void> {
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("season-confirm")
        .setLabel("Confirm")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId("season-cancel")
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary)
    );
    const message = await DiscordUtil.replyWithMessage(interaction, {
      embeds: [
        new EmbedBuilder()
          .setTitle("Confirm Season Operation")
          .setDescription(description),
      ],
      components: [row],
      flags: MessageFlags.Ephemeral,
    });
    const oldId = this.pendingByUser.get(interaction.user.id);
    if (oldId) this.pendingByMessage.delete(oldId);
    this.pendingByUser.delete(interaction.user.id);
    if (!message?.id) {
      console.warn(
        "event=season.confirm outcome=skipped reason=missing_message_id"
      );
      return; // Fail closed: a confirmation without a message ID cannot be claimed safely.
    }
    pending.messageId = message.id;
    pending.expiresAt = Date.now() + 5 * 60_000;
    this.pendingByMessage.set(message.id, pending);
    this.pendingByUser.set(interaction.user.id, message.id);
  }

  async handleButtonPress(interaction: ButtonInteraction): Promise<void> {
    const messageId = interaction.message?.id;
    const pending = messageId
      ? this.pendingByMessage.get(messageId)
      : undefined;
    if (!pending) {
      await interaction.reply({
        content: "This confirmation expired.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (
      pending.userId !== interaction.user.id ||
      !PermissionsUtil.hasRole(
        interaction.member as GuildMember,
        "organiserRole"
      ) ||
      !interaction.guildId
    ) {
      await interaction.reply({
        content: "Only the organiser who requested this may confirm.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (
      pending.expiresAt! < Date.now() ||
      pending.messageId !== interaction.message.id ||
      this.pendingByUser.get(interaction.user.id) !== interaction.message.id
    ) {
      this.pendingByMessage.delete(interaction.message.id);
      await interaction.reply({
        content: "This confirmation has expired or was replaced.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    // Claim synchronously, before acknowledging or making external changes.
    this.pendingByMessage.delete(interaction.message.id);
    this.pendingByUser.delete(interaction.user.id);
    if (interaction.customId === "season-cancel") {
      await interaction.update({
        content: "Season operation cancelled.",
        embeds: [],
        components: [],
      });
      return;
    }
    await interaction.update({
      content: "Applying season operation...",
      embeds: [],
      components: [],
    });
    try {
      const season =
        pending.kind === "end"
          ? await SeasonService.closeActiveSeason(
              SeasonClosureReason.MANUAL,
              pending.nextType,
              pending.seasonId
            )
          : pending.kind === "activate"
            ? await SeasonService.activate(pending.request)
            : await SeasonService.bootstrap(pending.type, pending.number);
      console.info(
        `event=season.operation outcome=succeeded kind=${pending.kind} season=${season.number}`
      );
      await interaction.editReply({
        content: `Season ${season.number} is active (${(season.type ?? SeasonType.RANKED).toLowerCase()}).${pending.kind === "activate" ? " Automatic rollovers are disabled. Review previous Discord announcements and any premature titles manually." : ""}`,
      });
    } catch (error) {
      console.error(
        `event=season.operation outcome=failed kind=${pending.kind} error_type=${error instanceof Error ? error.name : "unknown"}`
      );
      await interaction.editReply({
        content:
          error instanceof SeasonActivationError
            ? error.message
            : "Season operation failed; it may have partially completed. Check /season status before making a new request.",
      });
    }
  }

  private async status(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    await interaction.deferReply();
    try {
      const { season, finishedGames, pendingAnnouncements } =
        await SeasonService.getStatus();
      const effectiveDeadline =
        season.firstRolloverAt ?? season.rolloverDeadline;
      const deadline = effectiveDeadline
        ? `<t:${Math.floor(effectiveDeadline.getTime() / 1000)}:F> (<t:${Math.floor(effectiveDeadline.getTime() / 1000)}:R>)`
        : "Disabled";
      const embed = new EmbedBuilder()
        .setTitle(`Season ${season.number} Status`)
        .setColor(season.type === SeasonType.RELAXED ? "Aqua" : "Gold")
        .addFields(
          {
            name: "Type",
            value: season.type ?? SeasonType.RANKED,
            inline: true,
          },
          {
            name: "Games",
            value: SeasonService.formatGameProgress(season, finishedGames),
            inline: true,
          },
          {
            name: "Month limit",
            value: season.scheduledEndAt
              ? "Overridden for this season"
              : (season.monthLimit?.toString() ?? "Disabled"),
            inline: true,
          },
          {
            name: season.scheduledEndAt ? "Deadline (custom)" : "Deadline",
            value: deadline,
          },
          {
            name: "First scheduled rollover",
            value: season.firstRolloverAt
              ? `<t:${Math.floor(season.firstRolloverAt.getTime() / 1000)}:F> (takes priority over limits)`
              : "Not scheduled",
          },
          {
            name: "Ranked baseline",
            value: `${season.rankedGameLimit ?? season.gameLimit ?? "No"} games / ${season.rankedMonthLimit ?? season.monthLimit ?? "No"} months; Relaxed uses half`,
          },
          {
            name: "Next type",
            value: season.nextTypeOverride ?? "Automatic alternation",
            inline: true,
          },
          {
            name: "Rollover",
            value: season.rolloverPending
              ? "Pending current game"
              : (season.lifecycleState ?? "ACTIVE"),
            inline: true,
          },
          {
            name: "Announcement retries",
            value: `${pendingAnnouncements} block(s) pending`,
            inline: true,
          }
        );
      await interaction.editReply({ embeds: [embed] });
    } catch (error) {
      await interaction.editReply(
        error instanceof Error ? error.message : "No season status available."
      );
    }
  }

  private async view(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.openView(interaction, interaction.options.getInteger("number"));
  }

  async openView(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    seasonNumber: number | null
  ): Promise<void> {
    if (!interaction.deferred)
      await interaction.deferReply(
        interaction.isButton?.() ? { flags: MessageFlags.Ephemeral } : {}
      );
    const season = seasonNumber
      ? await prismaClient.season.findUnique({
          where: { number: seasonNumber },
        })
      : await SeasonService.getActiveSeason();
    if (!season) {
      await interaction.editReply(
        `Season ${seasonNumber ?? "active"} not found.`
      );
      return;
    }
    const [games, participations] = await Promise.all([
      prismaClient.game.findMany({
        where: { seasonId: season.id, finished: true },
        select: { id: true },
      }),
      prismaClient.gameParticipation.findMany({
        where: { seasonId: season.id },
        select: { gameId: true, playerId: true },
      }),
    ]);
    const sizesByGame = new Map<string, number>();
    const finishedGameIds = new Set(games.map((game) => game.id));
    let largestGame = 0;
    for (const { gameId } of participations) {
      if (!finishedGameIds.has(gameId)) continue;
      const size = (sizesByGame.get(gameId) ?? 0) + 1;
      sizesByGame.set(gameId, size);
      largestGame = Math.max(largestGame, size);
    }
    const embed = new EmbedBuilder()
      .setTitle(
        `📅 Season ${season.number} ${season.type === SeasonType.RELAXED ? "Relaxed" : "Ranked"} Stats`
      )
      .addFields(
        {
          name: "Start",
          value: season.startDate.toLocaleDateString(),
          inline: true,
        },
        {
          name: "End",
          value: season.endDate?.toLocaleDateString() ?? "Active",
          inline: true,
        },
        { name: "Total Games", value: games.length.toString(), inline: true },
        {
          name: "Unique Players",
          value: new Set(participations.map((p) => p.playerId)).size.toString(),
          inline: true,
        },
        {
          name: "Largest Game",
          value: largestGame.toString(),
          inline: true,
        }
      )
      .setFooter({ text: `Requested by ${interaction.user.tag}` })
      .setTimestamp();
    const message = await interaction.editReply({ embeds: [embed] });
    if (
      !interaction.isButton?.() &&
      !isBotDirectMessage(interaction) &&
      interaction.channelId !== Channels.botCommands?.id
    ) {
      setTimeout(() => message.delete().catch(() => undefined), 120_000);
    }
  }
}
