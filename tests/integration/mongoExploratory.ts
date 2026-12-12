// Separately invoked, bounded database experiments. Never registered in the
// permanent suite. All clients inherit the isolated worker's guarded URL.
import { Prisma, PrismaClient } from "@prisma/client";
import { EmbedBuilder } from "discord.js";
import {
  db,
  test,
  check,
  equal,
  barrier,
  player,
  season,
  uuid,
} from "./mongoFixtures";
import { readyMatch } from "./mongoMatches.test";
import {
  persistCompletedMatch,
  MatchStore,
} from "../../src/database/MatchPersistence";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { ConfigManager } from "../../src/ConfigManager";
import LeaderboardsCommand from "../../src/commands/LeaderboardsCommand";
import { executeAiTool } from "../../src/ai/AiTools";

const SEED = 20261127;
function random(seed: number) {
  let state = seed >>> 0;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % limit;
  };
}

async function plan(label: string, command: Prisma.InputJsonObject) {
  let raw;
  try {
    raw = await db.$runCommandRaw({
      explain: command,
      verbosity: "executionStats",
    });
  } catch (error) {
    if (
      /not authorized|not allowed|command not supported|not supported|unsupported|permission/i.test(
        String((error as Error).message)
      )
    ) {
      console.log("IT INFO exploratory plan unavailable " + label);
      return;
    }
    throw error;
  }
  const stages = JSON.stringify(raw.queryPlanner);
  const stats = raw.executionStats as {
    totalDocsExamined: number;
    totalKeysExamined: number;
    executionTimeMillis: number;
    nReturned: number;
  };
  check(
    Number.isFinite(stats?.totalDocsExamined) &&
      Number.isFinite(stats?.totalKeysExamined),
    "Explain returns measured counts"
  );
  // The planner object can contain rejected plans. Inspect only the winner.
  const winning = JSON.stringify(
    (raw.queryPlanner as { winningPlan: unknown }).winningPlan
  );
  check(stages && winning, "Explain returns winning plan");
  const scan = /"IXSCAN"/.test(winning)
    ? "IXSCAN"
    : /"COLLSCAN"/.test(winning)
      ? "COLLSCAN"
      : "OTHER";
  console.log(
    "IT INFO exploratory plan " +
      label +
      " " +
      scan +
      (/\bSORT\b/.test(winning) ? " SORT" : " no SORT") +
      " docs " +
      stats.totalDocsExamined +
      " keys " +
      stats.totalKeysExamined +
      " returned " +
      stats.nReturned +
      " ms " +
      stats.executionTimeMillis
  );
}

export function registerExploratoryTests() {
  test("exploratory seeded leaderboard pagination and larger query plans", async () => {
    console.log("IT INFO exploratory seed " + SEED);
    const next = random(SEED);
    const players = Array.from({ length: 512 }, (_, i) => ({
      id: "probe-player-" + String(i).padStart(4, "0"),
      discordSnowflake: String(200000000000000000n + BigInt(i)),
      latestIGN: "Probe" + String(i).padStart(4, "0"),
      minecraftAccounts: ["Probe" + String(i).padStart(4, "0")],
      ...(i % 7 === 0
        ? {}
        : i % 11 === 0
          ? { primaryMinecraftAccount: null }
          : { primaryMinecraftAccount: uuid(10000 + i) }),
    }));
    await db.player.createMany({ data: players });
    const command = new LeaderboardsCommand() as unknown as {
      generateLeaderboardEmbed(
        page: number,
        user: string,
        seasonNumber: number
      ): Promise<{ embed: EmbedBuilder; page: number; totalPages: number }>;
    };
    for (const [index, size] of [10, 11, 20, 21, 512].entries()) {
      // Generate deliberately tied values and shuffle ID order independently
      // of insertion order, Elo and activity.
      const entries = players.slice(0, size).map((p, i) => ({
        id: "probe-stat-" + String((i * (size - 1)) % size).padStart(4, "0"),
        playerId: p.id,
        elo: 900 + next(9) * 25,
        wins: next(7),
        losses: next(6),
        biggestWinStreak: next(4),
        name: p.latestIGN,
        discord: p.discordSnowflake,
      }));
      for (const [typeIndex, type] of (
        ["RANKED", "RELAXED"] as const
      ).entries()) {
        const number = 800 + index * 2 + typeIndex;
        const s = await db.season.create({
          data: {
            number,
            type,
            isActive: false,
            startDate: new Date("2026-01-01"),
          },
        });
        const rows = entries.map((r) => ({
          ...r,
          id: String(number) + "-" + r.id,
        }));
        await db.playerStats.createMany({
          data: rows.map(({ name: _name, discord: _discord, ...r }) => ({
            ...r,
            seasonId: s.id,
          })),
        });
        const expected = [...rows].sort((a, b) => {
          const score =
            type === "RANKED"
              ? b.elo - a.elo
              : b.wins - a.wins || b.biggestWinStreak - a.biggestWinStreak;
          return score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        });
        const personal = expected[expected.length - 1];
        const totalPages = Math.ceil(size / 10);
        const pageRequests =
          size === 512
            ? [0, 1, 25, 999]
            : Array.from({ length: totalPages + 1 }, (_, i) => i);
        for (const page of pageRequests) {
          const result = await command.generateLeaderboardEmbed(
            page,
            personal.discord,
            number
          );
          const actual = Math.min(page, totalPages - 1);
          equal(
            [result.page, result.totalPages],
            [actual, totalPages],
            "Page boundaries agree with reference"
          );
          equal(
            result.embed
              .toJSON()
              .fields?.map(
                (field) => field.name.match(/\*\*(Probe\d+)\*\*/)?.[1]
              ) ?? [],
            expected.slice(actual * 10, actual * 10 + 10).map((r) => r.name),
            "Every displayed page agrees with reference"
          );
          if (type === "RANKED")
            check(
              result.embed
                .toJSON()
                .footer?.text.includes("ranking: #" + size + " "),
              "Off-page personal rank agrees"
            );
        }
        const navi = (await executeAiTool(
          "get_leaderboard",
          JSON.stringify({ season: number, limit: 10 }),
          {
            discordUserId: personal.discord,
            guildId: "probe-guild",
            verifyMembership: async () => ({ member: true, organiser: false }),
          }
        )) as {
          status: string;
          entries: { player: string; position: number }[];
        };
        equal(navi.status, "ok", "Navi returns leaderboard");
        equal(
          navi.entries.map((r) => r.player),
          expected.slice(0, 10).map((r) => r.name),
          "Navi agrees with reference"
        );
        if (size === 512) {
          await plan(type.toLowerCase() + " leaderboard first page", {
            find: "PlayerStats",
            filter: { seasonId: s.id },
            sort:
              type === "RANKED"
                ? { elo: -1, _id: 1 }
                : { wins: -1, biggestWinStreak: -1, _id: 1 },
            limit: 10,
          });
          await plan(type.toLowerCase() + " leaderboard late page", {
            find: "PlayerStats",
            filter: { seasonId: s.id },
            sort:
              type === "RANKED"
                ? { elo: -1, _id: 1 }
                : { wins: -1, biggestWinStreak: -1, _id: 1 },
            skip: 500,
            limit: 10,
          });
          // Time the same production request shape before and after indexing.
          // Keep page order and identity fixed; no claim of statistical
          // significance from two samples on a remote test cluster.
          const measurePages = async (phase: string) => {
            for (const skip of [0, 250, 500]) {
              for (let sample = 0; sample < 2; sample++) {
                const start = performance.now();
                const result = await command.generateLeaderboardEmbed(
                  Math.floor(skip / 10),
                  personal.discord,
                  number
                );
                const elapsed = Math.round(performance.now() - start);
                equal(
                  result.embed
                    .toJSON()
                    .fields?.map(
                      (field) => field.name.match(/\*\*(Probe\d+)\*\*/)?.[1]
                    ),
                  expected.slice(skip, skip + 10).map((row) => row.name),
                  "Measured index phase preserves production leaderboard order"
                );
                if (type === "RANKED")
                  check(
                    result.embed
                      .toJSON()
                      .footer?.text.includes("ranking: #" + size + " "),
                    "Measured index phase preserves personal rank"
                  );
                console.log(
                  "IT INFO exploratory application ms " +
                    phase +
                    " " +
                    type.toLowerCase() +
                    " page " +
                    skip +
                    " sample " +
                    sample +
                    " " +
                    elapsed
                );
              }
            }
          };
          await measurePages("baseline");
          // Candidate indexes live only in the guarded disposable database.
          const sort: Prisma.InputJsonObject =
            type === "RANKED"
              ? { elo: -1, _id: 1 }
              : { wins: -1, biggestWinStreak: -1, _id: 1 };
          const name = "probe_" + type.toLowerCase() + "_order";
          await db.$runCommandRaw({
            createIndexes: "PlayerStats",
            indexes: [{ name, key: { seasonId: 1, ...sort } }],
          });
          try {
            for (const skip of [0, 250, 500]) {
              const shape = {
                find: "PlayerStats",
                filter: { seasonId: s.id },
                sort,
                skip,
                limit: 10,
              };
              await plan(type.toLowerCase() + " candidate page " + skip, shape);
            }
            await measurePages("candidate");
          } finally {
            await db.$runCommandRaw({
              dropIndexes: "PlayerStats",
              index: name,
            });
          }
        }
      }
      console.log(
        "IT INFO exploratory leaderboard size " + size + " ranked and relaxed"
      );
    }
    await plan("identity exact", {
      find: "Player",
      filter: { primaryMinecraftAccount: uuid(10001) },
    });
    await plan("identity insensitive regex", {
      find: "Player",
      filter: {
        primaryMinecraftAccount: {
          $regex: "^" + uuid(10001) + "$",
          $options: "i",
        },
      },
    });
    await plan("identity missing", {
      find: "Player",
      filter: { primaryMinecraftAccount: { $exists: false } },
    });
    await plan("identity null or missing", {
      find: "Player",
      filter: { primaryMinecraftAccount: null },
    });
  });

  test("exploratory repeated separate client match write conflicts and Elo variants", async () => {
    for (let i = 0; i < 3; i++) {
      const s = await season(900 + i);
      const players = await Promise.all(
        Array.from({ length: i === 1 ? 4 : 2 }, (_, j) =>
          player(900 + i * 10 + j)
        )
      );
      const game = await readyMatch(players, 10 + i);
      game.organiserNoElo = i === 2;
      game.isDoubleElo = i === 1;
      if (i === 1) {
        game.MVPPlayerRed = game.teams.RED[1].ignUsed;
        game.MVPPlayerBlue = game.teams.BLUE[1].ignUsed;
        equal(
          game.voteMvp(
            game.teams.RED[0].discordSnowflake,
            game.teams.RED[1].discordSnowflake
          ),
          {},
          "Valid MVP vote"
        );
      }
      const entered = barrier(),
        release = barrier();
      let intercepted = false;
      let staleFailure = false;
      const first = new PrismaClient().$extends({
        query: {
          game: {
            async findUnique({ args, query }) {
              const result = await query(args);
              if (!intercepted) {
                intercepted = true;
                equal(result, null, "First transaction sees no match");
                entered.release();
                await release.promise;
              }
              return result;
            },
          },
        },
      });
      const second = new PrismaClient();
      const store: MatchStore = {
        transaction: async (work) => {
          try {
            return await first.$transaction(
              (tx) => work(tx as unknown as Prisma.TransactionClient),
              { timeout: 60000 }
            );
          } catch (error) {
            staleFailure = true;
            const code = (error as { code?: string }).code;
            console.log(
              "IT INFO exploratory stale match transaction " +
                (code ?? "application rejection")
            );
            throw error;
          }
        },
        findCommitted: (id) => second.game.findUnique({ where: { id } }),
      };
      const pending = persistCompletedMatch(game, store);
      try {
        await Promise.race([
          entered.promise,
          pending.then(() => {
            throw new Error("First transaction did not reach read barrier");
          }),
        ]);
        const committed = await persistCompletedMatch(game, {
          transaction: (work) => second.$transaction(work, { timeout: 60000 }),
          findCommitted: (id) => second.game.findUnique({ where: { id } }),
        });
        release.release();
        equal(
          (await pending).id,
          committed.id,
          "Stale transaction resolves same durable match"
        );
        check(
          intercepted && staleFailure,
          "First transaction actually failed before durable readback"
        );
        equal(
          await second.game.count({ where: { seasonId: s.id } }),
          1,
          "One game committed"
        );
        equal(
          await second.gameParticipation.count({
            where: { gameId: committed.id },
          }),
          players.length,
          "Exactly one participation per player"
        );
        equal(
          await second.eloHistory.count({ where: { gameId: committed.id } }),
          i === 2 ? 0 : players.length,
          "Rated history only"
        );
        const stats = await second.playerStats.findMany({
          where: { seasonId: s.id },
        });
        const config = ConfigManager.getConfig();
        // All players start at Elo 1000 and both teams have equal mean.
        // Independent arithmetic: K = round(5 + 45 * exp(-200/400)) = 32.
        const base = 16;
        for (const [j, p] of players.entries()) {
          const winning = j < players.length / 2;
          const captain = j === 0 || j === players.length / 2;
          const mvp = i === 1 && !captain;
          const voted = i === 1 && j === 0;
          const expected =
            i === 2
              ? 1000
              : 1000 +
                (winning ? base * (i === 1 ? 2 : 1) : -base) +
                (captain ? config.captainBonus : 0) +
                (mvp ? config.mvpBonus : 0) +
                (voted ? 1 : 0);
          const row = stats.find((r) => r.playerId === p.id);
          equal(
            [row?.wins, row?.losses, row?.elo],
            [winning ? 1 : 0, winning ? 0 : 1, expected],
            "Independent match statistics and Elo"
          );
        }
        equal(
          committed.unratedReason,
          i === 2 ? "ORGANISER_SELECTED" : null,
          "Unrated reason"
        );
        equal(committed.doubleElo, i === 1, "Double Elo flag persisted");
      } finally {
        release.release();
        try {
          await pending;
        } finally {
          await Promise.all([first.$disconnect(), second.$disconnect()]);
          await CurrentGameManager.resetCurrentGame();
        }
      }
    }
  });
}
