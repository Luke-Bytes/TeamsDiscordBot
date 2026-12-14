import {
  Game,
  Player,
  PlayerStats,
  Prisma,
  PrismaClient,
  Season,
} from "@prisma/client";
import { GameInstance } from "../database/GameInstance";
import { persistCompletedMatch } from "./MatchPersistence";

/** Same delegates and extensions for the bot and credential-safe maintenance
 * reports. Extension calls remain bound to the client that owns them.
 */
export function createPrismaClient(log: Prisma.LogLevel[]) {
  async function requireActiveSeasonForPrismaExtension(): Promise<Season> {
    const season = await client.season.findFirst({
      where: { isActive: true },
      orderBy: { number: "desc" },
    });
    if (!season) {
      throw new Error(
        "No active season found. Please activate a season first."
      );
    }
    return season;
  }

  const client = new PrismaClient({ log }).$extends({
    model: {
      player: {
        async byDiscordSnowflake(
          discordSnowflake: string
        ): Promise<Player | null> {
          return client.player.findUnique({
            where: {
              discordSnowflake,
            },
          });
        },

        async byMinecraftAccount(
          minecraftAccount: string
        ): Promise<Player | null> {
          return await client.player.findFirst({
            where: {
              OR: [
                {
                  minecraftAccounts: { has: minecraftAccount },
                },
                {
                  primaryMinecraftAccount: minecraftAccount,
                },
              ],
            },
          });
        },

        async getPlayerStatsForCurrentSeason(
          playerId: string
        ): Promise<PlayerStats> {
          const season = await requireActiveSeasonForPrismaExtension();

          let playerStats = await client.playerStats.findUnique({
            where: {
              playerId_seasonId: {
                playerId,
                seasonId: season.id,
              },
            },
          });

          playerStats ??= await client.playerStats.create({
            data: {
              playerId,
              seasonId: season.id,
              elo: 1000,
            },
          });

          return playerStats;
        },
      },

      game: {
        async saveGameFromInstance(gameInstance: GameInstance): Promise<Game> {
          return persistCompletedMatch(gameInstance, {
            transaction: <T>(
              work: (tx: Prisma.TransactionClient) => Promise<T>
            ): Promise<T> =>
              // Extended Prisma clients have different generated delegate types.
              client.$transaction(
                (tx) => work(tx as unknown as Prisma.TransactionClient),
                { maxWait: 10_000, timeout: 60_000 }
              ),
            findCommitted: (matchId) =>
              client.game.findUnique({ where: { id: matchId } }),
          });
        },
      },
    },
  });
  return client;
}

export const prismaClient = createPrismaClient(["info", "warn", "error"]);
