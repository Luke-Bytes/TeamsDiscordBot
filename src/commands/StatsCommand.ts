import {
  AttachmentBuilder,
  ButtonInteraction,
  MessageFlags,
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  EmbedBuilder,
  SlashCommandOptionsOnlyBuilder,
} from "discord.js";
import { isBotDirectMessage } from "./CommandContexts";
import { Command } from "./CommandInterface.js";
import { EloUtil } from "../util/EloUtil.js";
import { PrismaUtils } from "../util/PrismaUtils.js";
import { Channels } from "../Channels";
import { prismaClient } from "../database/prismaClient.js";
import { SeasonService } from "../database/SeasonService";
import { Player, SeasonType, Team } from "@prisma/client";
import { escapeText } from "../util/Utils";
import { loadMinecraftHead } from "../util/MinecraftHead";
import { DEFAULT_TIER_LIST_CONFIG } from "../ConfigManager";
import { MojangAPI } from "../api/MojangAPI";
import { statsEasterEggs } from "../logic/EasterEggs";

const HEAD_TIMEOUT_MS = 1500;
const HEAD_FILENAME = "minecraft-head.png";

export default class StatsCommand implements Command {
  public name = "stats";
  public description = "Get the stats of yourself or another player";
  public data: SlashCommandOptionsOnlyBuilder;
  public buttonIds: string[] = [];

  constructor() {
    this.data = new SlashCommandBuilder()
      .setName("stats")
      .setDescription("Get the stats of yourself or another player.")
      .addStringOption((option) =>
        option
          .setName("player")
          .setDescription(
            "the player to fetch stats for, or blank for yourself"
          )
          .setRequired(false)
      )
      .addIntegerOption((option) =>
        option
          .setName("season")
          .setDescription(
            "the season number to fetch stats for (default: current season)"
          )
          .setRequired(false)
      )
      .addBooleanOption((option) =>
        option
          .setName("detailed")
          .setDescription("show all stats")
          .setRequired(false)
      );
  }
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const input = (
      interaction.options.getString("player", false) ?? interaction.user.id
    ).replace(/<@([^>]+)>/g, "$1");
    await this.open(
      interaction,
      input,
      interaction.options.getInteger("season"),
      interaction.options.getBoolean("detailed") ?? false
    );
  }

  async open(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    target: string | Player,
    requestedSeasonNumber: number | null,
    detailed: boolean,
    privateView = false
  ): Promise<void> {
    if (!interaction.deferred)
      await interaction.deferReply(
        privateView ? { flags: MessageFlags.Ephemeral } : {}
      );
    const botCommandsChannelId = Channels.botCommands?.id;
    const player =
      typeof target === "string"
        ? await PrismaUtils.findPlayer(target)
        : target;
    if (!player) {
      const msg = await interaction.editReply({ content: "Player not found." });
      if (!privateView) setTimeout(() => msg.delete().catch(() => {}), 15_000);
      return;
    }

    const season = requestedSeasonNumber
      ? await prismaClient.season.findUnique({
          where: { number: requestedSeasonNumber },
        })
      : await SeasonService.requireActiveSeason();
    if (!season) {
      await interaction.editReply(
        `Season #${requestedSeasonNumber} not found. Are you a time traveller?`
      );
      return;
    }
    const seasonNumber = requestedSeasonNumber ?? season.number;

    const stats = await prismaClient.playerStats.findUnique({
      where: {
        playerId_seasonId: { playerId: player.id, seasonId: season.id },
      },
    });
    if (!stats) {
      const msg = await interaction.editReply({
        content: `No stats found for this player in Season ${seasonNumber}.`,
      });
      if (!privateView) setTimeout(() => msg.delete().catch(() => {}), 15_000);
      return;
    }

    const wins = stats.wins,
      losses = stats.losses;
    const winLossRatio = losses === 0 ? wins : wins / losses;

    const userDisplayName = escapeText(player.latestIGN || "Unknown player");
    const headIdentifier = MojangAPI.validUUID(player.primaryMinecraftAccount)
      ? player.primaryMinecraftAccount
      : player.latestIGN;
    const head = headIdentifier
      ? await loadMinecraftHead(
          headIdentifier,
          128,
          DEFAULT_TIER_LIST_CONFIG.image.headUrlTemplate,
          fetch,
          HEAD_TIMEOUT_MS
        )
      : null;

    let avatarUrl: string | undefined;
    if (head) {
      avatarUrl = `attachment://${HEAD_FILENAME}`;
    } else {
      const fetchedMember = await interaction.guild?.members
        .fetch(player.discordSnowflake)
        .catch(() => null);
      const avatarUser =
        fetchedMember ??
        (await interaction.client.users
          .fetch(player.discordSnowflake)
          .catch(() => null));
      avatarUrl = avatarUser?.displayAvatarURL();
    }

    let winLossDisplay = winLossRatio.toFixed(2);
    if (wins > 0 && losses === 0) winLossDisplay += " 💯";
    let winStreakDisplay =
      stats.winStreak >= 3 ? `${stats.winStreak} 🔥` : `${stats.winStreak}`;

    const totalGames = wins + losses;
    const avgEloChange =
      totalGames > 0 ? ((stats.elo - 1000) / totalGames).toFixed(2) : "0.00";

    const [higherRankCount, totalPlayers] = await Promise.all([
      prismaClient.playerStats.count({
        where: { seasonId: season.id, elo: { gt: stats.elo } },
      }),
      prismaClient.playerStats.count({ where: { seasonId: season.id } }),
    ]);
    const seasonRank = higherRankCount + 1;
    const percentile =
      totalPlayers > 0
        ? (((totalPlayers - seasonRank) / totalPlayers) * 100).toFixed(1) + "%"
        : "0.0%";

    const easterEggs = statsEasterEggs(
      stats,
      season.type === SeasonType.RANKED
    );
    const embed = new EmbedBuilder()
      .setColor(easterEggs.shiny ? "#F5C542" : "#5865F2")
      .setTitle(
        easterEggs.shiny
          ? "✨ 🌈 Friendly Wars Stats 🌈 ✨"
          : "📊 Friendly Wars Stats"
      )
      .setThumbnail(avatarUrl ?? null);
    const flavour = [
      ...(easterEggs.shiny ? ["✦ **Shiny encounter!** ✦"] : []),
      ...easterEggs.lines.map((line) => `*${line}*`),
    ];
    if (flavour.length) embed.setDescription(flavour.join("\n"));

    if (detailed) {
      const [mvpCount, captainCount, captainWinCount, doubleEloWins, lastGP] =
        await Promise.all([
          prismaClient.gameParticipation.count({
            where: { playerId: player.id, seasonId: season.id, mvp: true },
          }),
          prismaClient.gameParticipation.count({
            where: { playerId: player.id, seasonId: season.id, captain: true },
          }),
          prismaClient.gameParticipation.count({
            where: {
              playerId: player.id,
              seasonId: season.id,
              captain: true,
              OR: [
                { team: Team.RED, game: { winner: Team.RED } },
                { team: Team.BLUE, game: { winner: Team.BLUE } },
              ],
            },
          }),
          prismaClient.gameParticipation.count({
            where: {
              playerId: player.id,
              seasonId: season.id,
              game: {
                doubleElo: true,
                OR: [
                  { eloRated: true },
                  { eloRated: null },
                  { eloRated: { isSet: false } },
                ],
              },
              OR: [
                { team: Team.RED, game: { winner: Team.RED } },
                { team: Team.BLUE, game: { winner: Team.BLUE } },
              ],
            },
          }),
          prismaClient.gameParticipation.findFirst({
            where: { playerId: player.id, seasonId: season.id },
            orderBy: { game: { endTime: "desc" } },
            select: { game: { select: { endTime: true } } },
          }),
        ]);

      const captainWinRate =
        captainCount > 0
          ? ((captainWinCount / captainCount) * 100).toFixed(1) + "%"
          : "N/A";
      const lastGameDate = lastGP?.game.endTime.toDateString() ?? "N/A";

      embed.addFields(
        { name: "Player", value: userDisplayName, inline: true },
        {
          name: "Elo",
          value:
            season.type !== SeasonType.RELAXED
              ? `${Math.round(stats.elo)} ${EloUtil.getEloEmoji(stats.elo)}`
              : "Unavailable in Relaxed seasons",
          inline: true,
        },
        {
          name: "Season Rank",
          value:
            season.type !== SeasonType.RELAXED
              ? `#${seasonRank}/${totalPlayers} (${percentile})`
              : "Unranked",
          inline: true,
        },
        { name: "Win/Loss Ratio", value: winLossDisplay, inline: true },
        { name: "Wins", value: `${wins}`, inline: true },
        { name: "Losses", value: `${losses}`, inline: true },
        { name: "Current Win Streak", value: winStreakDisplay, inline: true },
        {
          name: "Current Losing Streak",
          value: `${stats.loseStreak}`,
          inline: true,
        },
        {
          name: "Biggest Win Streak",
          value: `${stats.biggestWinStreak}`,
          inline: true,
        },
        {
          name: "Biggest Lose Streak",
          value: `${stats.biggestLosingStreak}`,
          inline: true,
        },
        { name: "MVP Count", value: `${mvpCount}`, inline: true },
        { name: "Captain Count", value: `${captainCount}`, inline: true },
        { name: "Captain Win Rate", value: captainWinRate, inline: true },
        {
          name: "Double Elo Wins",
          value:
            season.type !== SeasonType.RELAXED
              ? `${doubleEloWins}`
              : "Unavailable",
          inline: true,
        },
        {
          name: "Average Elo Change per Game",
          value:
            season.type !== SeasonType.RELAXED ? avgEloChange : "Unavailable",
          inline: true,
        },
        { name: "Last Game Date", value: lastGameDate, inline: true }
      );
    } else {
      const winRate =
        totalGames > 0 ? ((wins / totalGames) * 100).toFixed(1) + "%" : "0.0%";
      const winsLabel = wins === 1 ? "Win" : "Wins";
      const lossesLabel = losses === 1 ? "Loss" : "Losses";
      const currentStreak =
        stats.winStreak > 0
          ? `${stats.winStreak} ${stats.winStreak === 1 ? "Win" : "Wins"}${stats.winStreak >= 3 ? " 🔥" : ""}`
          : stats.loseStreak > 0
            ? `${stats.loseStreak} ${stats.loseStreak === 1 ? "Loss" : "Losses"}`
            : "—";

      embed.addFields(
        { name: "Player", value: userDisplayName, inline: true },
        {
          name: "Elo",
          value:
            season.type !== SeasonType.RELAXED
              ? `${Math.round(stats.elo)} ${EloUtil.getEloEmoji(stats.elo)}`
              : "Unavailable in Relaxed seasons",
          inline: true,
        },
        {
          name: "Season Rank",
          value:
            season.type !== SeasonType.RELAXED
              ? `#${seasonRank}/${totalPlayers} (${percentile})`
              : "Unranked",
          inline: true,
        },
        {
          name: "Win/Loss Record",
          value: `${wins} ${winsLabel} - ${losses} ${lossesLabel}`,
          inline: true,
        },
        { name: "Win Rate", value: winRate, inline: true },
        { name: "Current Streak", value: currentStreak, inline: true }
      );
    }

    embed
      .setFooter({
        text: `Requested by ${interaction.user.tag} | Season ${seasonNumber}`,
        iconURL: interaction.user.displayAvatarURL(),
      })
      .setTimestamp();

    const msg = await interaction.editReply({
      embeds: [embed],
      allowedMentions: { parse: [] },
      ...(head
        ? { files: [new AttachmentBuilder(head, { name: HEAD_FILENAME })] }
        : {}),
    });
    if (
      !privateView &&
      !isBotDirectMessage(interaction) &&
      interaction.channelId !== botCommandsChannelId
    ) {
      setTimeout(() => msg.delete().catch(() => {}), 120_000);
    }
  }
}
