import { Prisma } from "@prisma/client";
import { db, check } from "./mongoFixtures";

// Representative native Mongo query shapes, not a claim that Prisma emits
// identical commands. Small fixtures can legitimately favour collection scans.
export async function inspectQueryPlans() {
  const player = await db.player.findFirstOrThrow({
    where: { primaryMinecraftAccount: { not: null } },
  });
  const season = await db.season.findUniqueOrThrow({ where: { number: 401 } });
  const rankSeason = await db.season.findUniqueOrThrow({
    where: { number: 391 },
  });
  const largeRankSeason = await db.season.findUniqueOrThrow({
    where: { number: 393 },
  });
  const signup = await db.eventSignup.findFirstOrThrow({
    where: { status: "RESERVE" },
  });
  const historical = await db.season.findUniqueOrThrow({
    where: { number: 301 },
  });
  const participant = await db.gameParticipation.findFirstOrThrow({
    where: { seasonId: historical.id },
  });
  const punished = await db.playerPunishment.findFirstOrThrow({
    where: { punishmentExpiry: { gt: new Date("2026-01-01") } },
  });
  const queries: { label: string; command: Prisma.InputJsonObject }[] = [
    {
      label: "identity",
      command: {
        find: "Player",
        filter: { primaryMinecraftAccount: player.primaryMinecraftAccount! },
      },
    },
    {
      label: "punishment expiry",
      command: {
        find: "PlayerPunishment",
        filter: {
          playerId: punished.playerId,
          punishmentExpiry: { $gt: { $date: "2026-01-01T00:00:00.000Z" } },
        },
      },
    },
    {
      label: "season games",
      command: {
        find: "Game",
        filter: { seasonId: historical.id, finished: true },
      },
    },
    {
      label: "historical participations",
      command: {
        find: "GameParticipation",
        filter: { seasonId: historical.id, playerId: participant.playerId },
      },
    },
    {
      label: "Elo history",
      command: {
        find: "EloHistory",
        filter: { seasonId: historical.id },
        sort: { createdAt: 1 },
      },
    },
    {
      label: "event reserves",
      command: {
        find: "EventSignup",
        filter: { eventId: signup.eventId, status: "RESERVE" },
        sort: { queuedAt: 1, _id: 1 },
      },
    },
    {
      label: "Navi win-rate population",
      command: {
        find: "PlayerStats",
        filter: { seasonId: rankSeason.id },
        projection: { _id: 0, playerId: 1, wins: 1, losses: 1 },
        limit: 10001,
      },
    },
    {
      label: "Navi grouped season statistics",
      command: {
        aggregate: "PlayerStats",
        pipeline: [
          { $match: { seasonId: largeRankSeason.id } },
          {
            $group: {
              _id: "$playerId",
              wins: { $sum: "$wins" },
              losses: { $sum: "$losses" },
            },
          },
          { $sort: { _id: 1 } },
          { $limit: 10001 },
        ],
        cursor: {},
      },
    },
    {
      label: "Navi completed captain aggregation",
      command: {
        aggregate: "GameParticipation",
        pipeline: [
          { $match: { seasonId: largeRankSeason.id, captain: true } },
          {
            $lookup: {
              from: "Game",
              localField: "gameId",
              foreignField: "_id",
              as: "game",
            },
          },
          { $unwind: "$game" },
          { $match: { "game.finished": true } },
          {
            $group: {
              _id: "$playerId",
              games: { $sum: 1 },
              wins: {
                $sum: { $cond: [{ $eq: ["$team", "$game.winner"] }, 1, 0] },
              },
            },
          },
          { $sort: { _id: 1 } },
          { $limit: 10001 },
        ],
        cursor: {},
      },
    },
    {
      label: "leaderboard",
      command: {
        find: "PlayerStats",
        filter: { seasonId: season.id },
        sort: { elo: -1, _id: 1 },
        skip: 10,
        limit: 10,
      },
    },
  ];
  for (const { label, command } of queries) {
    let raw;
    try {
      raw = await db.$runCommandRaw({
        explain: command,
        verbosity: "executionStats",
      });
    } catch (error) {
      // Atlas tiers and restricted database users may not support explain.
      // This is optional evidence, separate from the mandatory index tests.
      const message = error instanceof Error ? error.message : "";
      if (
        /not authorized|not allowed|command not supported|not supported|unsupported|permission/i.test(
          message
        )
      ) {
        console.log("IT INFO query plans unavailable for configured database");
        return;
      }
      throw error;
    }
    const aggregationStages = Array.isArray(raw.stages)
      ? (raw.stages as Record<string, unknown>[])
      : [];
    const cursor = (aggregationStages.find((stage) => stage.$cursor)?.$cursor ??
      raw) as Record<string, unknown>;
    const planner = cursor.queryPlanner as
      | { winningPlan?: unknown }
      | undefined;
    const stats = cursor.executionStats as
      | { totalDocsExamined?: number; totalKeysExamined?: number }
      | undefined;
    check(
      planner?.winningPlan && stats,
      "Mongo explain returned execution evidence"
    );
    const stages = JSON.stringify(planner.winningPlan);
    const scan = /"IXSCAN"/.test(stages)
      ? "IXSCAN"
      : /"COLLSCAN"/.test(stages)
        ? "COLLSCAN"
        : "OTHER";
    const sort = /"SORT"/.test(stages) ? "SORT" : "no SORT";
    const docs =
      typeof stats.totalDocsExamined === "number" ? stats.totalDocsExamined : 0;
    const keys =
      typeof stats.totalKeysExamined === "number" ? stats.totalKeysExamined : 0;
    const lookup = aggregationStages.find((stage) => stage.$lookup);
    const lookupIndexes = Array.isArray(lookup?.indexesUsed)
      ? lookup.indexesUsed
          .filter(
            (index): index is string =>
              typeof index === "string" && /^[a-zA-Z0-9_-]+$/.test(index)
          )
          .join(" ")
      : "";
    const lookupSummary = lookup
      ? " lookup_indexes " +
        (lookupIndexes || "none") +
        " lookup_docs " +
        (typeof lookup.totalDocsExamined === "number"
          ? lookup.totalDocsExamined
          : "unknown")
      : "";
    console.log(
      "IT INFO plan " +
        label +
        " " +
        scan +
        " " +
        sort +
        " docs " +
        docs +
        " keys " +
        keys +
        lookupSummary
    );
  }
}
