import { Snowflake } from "discord.js";
import { prismaClient } from "./prismaClient";
import { Player, PlayerStats } from "@prisma/client";
import { SeasonService } from "./SeasonService";

// wrapper class for Player
export class PlayerInstance {
  playerId: string;

  // season based fields from PlayerStats
  readonly statsSeasonId: string;
  elo: number;
  wins: number;
  losses: number;
  winStreak: number;
  loseStreak: number;
  biggestWinStreak: number;
  biggestLosingStreak: number;

  // persistent Player fields
  discordSnowflake: string;
  minecraftAccounts: string[];
  primaryMinecraftAccount?: string;
  latestIGN?: string;

  // used in memory during a game
  ignUsed?: string;
  captain?: boolean;
  draftSlotPlacement?: number;

  constructor(player: Player, stats: PlayerStats) {
    this.playerId = player.id;

    // Fill from PlayerStats
    this.statsSeasonId = stats.seasonId;
    this.elo = stats.elo;
    this.wins = stats.wins;
    this.losses = stats.losses;
    this.winStreak = stats.winStreak;
    this.loseStreak = stats.loseStreak;
    this.biggestWinStreak = stats.biggestWinStreak;
    this.biggestLosingStreak = stats.biggestLosingStreak;

    // Fill from Player (persistent data)
    this.discordSnowflake = player.discordSnowflake;
    this.minecraftAccounts = player.minecraftAccounts;
    this.primaryMinecraftAccount = player.primaryMinecraftAccount ?? undefined;
    this.latestIGN = player.latestIGN ?? undefined;
  }

  public static async byDiscordSnowflake(
    discordSnowflake: Snowflake,
    expectedPlayerId?: string
  ) {
    let player: Player | null = null;
    if (!expectedPlayerId) {
      player = await prismaClient.player.byDiscordSnowflake(discordSnowflake);
      if (!player) {
        player = await prismaClient.player.create({
          data: { discordSnowflake, minecraftAccounts: [] },
        });
      }
    }

    const playerId = expectedPlayerId ?? player?.id;
    if (!playerId) throw new Error("Missing registration player ID.");
    const season = await SeasonService.requireActiveSeason();

    let stats = await prismaClient.playerStats.findUnique({
      where: {
        playerId_seasonId: {
          playerId,
          seasonId: season.id,
        },
      },
    });

    // Resolve existing season statistics first, so the authoritative
    // returning-player identity read is closer to the roster commit.
    if (expectedPlayerId)
      player = await prismaClient.player.byDiscordSnowflake(discordSnowflake);
    if (!player || player.id !== playerId)
      throw new Error("The registration player profile changed.");

    if (!stats) {
      stats = await prismaClient.playerStats.create({
        data: {
          playerId,
          seasonId: season.id,
          elo: 1000,
          wins: 0,
          losses: 0,
          winStreak: 0,
          loseStreak: 0,
          biggestWinStreak: 0,
          biggestLosingStreak: 0,
        },
      });
      if (expectedPlayerId) {
        player = await prismaClient.player.byDiscordSnowflake(discordSnowflake);
        if (!player || player.id !== playerId)
          throw new Error("The registration player profile changed.");
      }
    }

    return new PlayerInstance(player, stats);
  }

  public static async testValues(): Promise<PlayerInstance> {
    const playerCount = await prismaClient.player.count();

    const newPlayer = await prismaClient.player.create({
      data: {
        discordSnowflake: `testSnowflake${playerCount + 1}`,
        minecraftAccounts: [`Phi${playerCount + 1}`],
        latestIGN: `Phi${playerCount + 1}`,
      },
    });

    let testSeason = await prismaClient.season.findUnique({
      where: { number: 1 },
    });
    if (!testSeason) {
      testSeason = await prismaClient.season.create({
        data: {
          number: 1,
          name: "Season 1",
          startDate: new Date(),
        },
      });
    }

    const randomElo = Math.floor(Math.random() * (1500 - 800 + 1)) + 800;
    const randomWins = Math.floor(Math.random() * 21);
    const randomLosses = Math.floor(Math.random() * 21);
    const randomWinStreak = Math.floor(Math.random() * 11);
    const randomLoseStreak = Math.floor(Math.random() * 6);

    const newStats = await prismaClient.playerStats.create({
      data: {
        playerId: newPlayer.id,
        seasonId: testSeason.id,
        elo: randomElo,
        wins: randomWins,
        losses: randomLosses,
        winStreak: randomWinStreak,
        loseStreak: randomLoseStreak,
        biggestWinStreak: randomWinStreak,
        biggestLosingStreak: randomLoseStreak,
      },
    });

    const playerInstance = new PlayerInstance(newPlayer, newStats);
    playerInstance.ignUsed = `Rho${playerCount + 1}`;

    return playerInstance;
  }
}
