import type { Game, MatchCleanupState, Prisma } from "@prisma/client";
import type { MatchStore } from "../../src/database/MatchPersistence";
import { prismaClient } from "../../src/database/prismaClient";
import { recordTestFailure } from "./test";
import { eventDraftService } from "../../src/logic/EventDraftService";

// Match the ordinary-game offline baseline previously installed by the
// event picking ownership test module. Draft tests explicitly override the
// singleton or use isolated EventDraftService instances with database fixtures.
eventDraftService.getActiveDraftByGuild = async () => null;

// Conversational Navi tests without an identity fixture previously exercised
// an unavailable database through an actual connection timeout. Model that
// same failure locally, not a successful "unlinked" response.
// All other player lookups require an explicit fixture.
prismaClient.player.findUnique = ((args: {
  where?: { discordSnowflake?: string };
  select?: Record<string, unknown>;
}) => {
  const error = new Error("Unmocked offline player lookup");
  if (
    typeof args?.where?.discordSnowflake !== "string" ||
    args?.select?.latestIGN !== true ||
    Object.keys(args.select).length !== 1
  ) {
    recordTestFailure(error);
  }
  return Promise.reject(error);
}) as typeof prismaClient.player.findUnique;

// Shared database boundary for real match persistence, used by both the
// atomic-write regressions and the continuous Friendly War journey.
export type OfflineMatchStats = {
  id: string;
  playerId: string;
  seasonId: string;
  elo: number;
  wins: number;
  losses: number;
  winStreak: number;
  loseStreak: number;
  biggestWinStreak: number;
  biggestLosingStreak: number;
};
type MatchState = {
  games: Record<string, Game>;
  stats: Record<string, OfflineMatchStats>;
  participations: Prisma.GameParticipationUncheckedCreateInput[];
  histories: Prisma.EloHistoryUncheckedCreateInput[];
};

export function createMatchPersistenceFixture({
  players,
  stats,
  seasonId,
  seasonType = "RANKED",
}: {
  players: { id: string; discordSnowflake: string }[];
  stats: OfflineMatchStats[];
  seasonId: string;
  seasonType?: "RANKED" | "RELAXED";
}) {
  let state: MatchState = {
    games: {},
    stats: Object.fromEntries(
      stats.map((row) => [row.playerId, structuredClone(row)])
    ),
    participations: [],
    histories: [],
  };
  let failWrite = 0;
  let writeIndex = 0;
  let failAfterCommit = false;
  let failRead = false;
  let queue = Promise.resolve();
  const tick = () => {
    writeIndex++;
    if (failWrite === writeIndex)
      throw new Error(`Injected database write failure ${writeIndex}`);
  };
  const store: MatchStore = {
    async transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
      // Model a serialized, all-or-nothing transaction, not Mongo failover.
      const previous = queue;
      let release: () => void = () => {};
      queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      writeIndex = 0;
      const copy: MatchState = structuredClone(state);
      const tx = {
        game: {
          findUnique: async ({ where }: any) => copy.games[where.id] ?? null,
          create: async ({ data }: any) => {
            tick();
            if (copy.games[data.id]) throw new Error("Duplicate game ID");
            const record = {
              ...data,
              seasonId: data.season.connect.id,
            } as Game;
            copy.games[data.id] = record;
            return record;
          },
        },
        season: {
          findFirst: async () => ({ id: seasonId, type: seasonType }),
        },
        player: {
          findUnique: async ({ where }: any) => {
            return (
              players.find(
                (player) => player.discordSnowflake === where.discordSnowflake
              ) ?? null
            );
          },
        },
        playerStats: {
          findUnique: async ({ where }: any) =>
            copy.stats[where.playerId_seasonId.playerId] ?? null,
          create: async ({ data }: any) => {
            tick();
            if (copy.stats[data.playerId]) throw new Error("Duplicate stats");
            const row = {
              id: `stats-${data.playerId}`,
              playerId: data.playerId,
              seasonId: data.seasonId,
              elo: data.elo,
              wins: 0,
              losses: 0,
              winStreak: 0,
              loseStreak: 0,
              biggestWinStreak: 0,
              biggestLosingStreak: 0,
            };
            copy.stats[data.playerId] = row;
            return row;
          },
          updateMany: async ({ where, data }: any) => {
            tick();
            const row = Object.values(copy.stats).find(
              (s) => s.id === where.id
            );
            if (
              !row ||
              Object.entries(where).some(
                ([key, value]) =>
                  key !== "id" && row[key as keyof OfflineMatchStats] !== value
              )
            )
              return { count: 0 };
            Object.assign(row, data);
            return { count: 1 };
          },
        },
        gameParticipation: {
          create: async ({ data }: any) => {
            tick();
            const key = `${data.gameId}:${data.playerId}`;
            if (
              copy.participations.some(
                (row) =>
                  row.gameId === data.gameId && row.playerId === data.playerId
              )
            )
              throw new Error("Duplicate participation");
            copy.participations.push({ ...data });
            return { id: key };
          },
        },
        eloHistory: {
          create: async ({ data }: any) => {
            tick();
            const key = `${data.gameId}:${data.playerId}`;
            if (
              copy.histories.some(
                (row) =>
                  row.gameId === data.gameId && row.playerId === data.playerId
              )
            )
              throw new Error("Duplicate history");
            copy.histories.push({ ...data });
            return { id: key };
          },
        },
      };
      try {
        const result = await work(tx as unknown as Prisma.TransactionClient);
        state = copy;
        if (failAfterCommit) {
          failAfterCommit = false;
          throw new Error("Lost acknowledgement after commit");
        }
        return result;
      } finally {
        release();
      }
    },
    async findCommitted(id: string) {
      if (failRead) throw new Error("Read unavailable");
      return state.games[id] ?? null;
    },
  };
  return {
    store,
    state: () => structuredClone(state),
    markCleanup: ({
      where,
      data,
    }: {
      where: { id: string; cleanupState: MatchCleanupState };
      data: { cleanupState: MatchCleanupState; cleanupCompletedAt: Date };
    }) => {
      const record = state.games[where.id];
      if (!record || record.cleanupState !== where.cleanupState)
        return { count: 0 };
      Object.assign(record, data);
      return { count: 1 };
    },
    failAt: (n: number) => {
      failWrite = n;
    },
    failAfterCommit: () => {
      failAfterCommit = true;
    },
    failConfirmationRead: () => {
      failRead = true;
    },
  };
}
