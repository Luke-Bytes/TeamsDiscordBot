import { Prisma, Team } from "@prisma/client";
import { db, test, equal, check, season } from "./mongoFixtures";
import { executeAiTool } from "../../src/ai/AiTools";

type Record = {
  wins: number;
  losses: number;
  mvps: number;
  captainGames: number;
  captainWins: number;
};
const empty = (): Record => ({
  wins: 0,
  losses: 0,
  mvps: 0,
  captainGames: 0,
  captainWins: 0,
});

test("Navi complete rankings use real multi-season participation exact ties and bounded grouped queries", async () => {
  const ranked = await season(393);
  const relaxed = await season(394, "RELAXED");
  const players = Array.from({ length: 303 }, (_, i) => ({
    id: "navi-large-" + i,
    discordSnowflake: String(210000000000000000n + BigInt(i)),
    latestIGN: "NaviLarge" + i,
    minecraftAccounts: [],
  }));
  await db.player.createMany({ data: players });
  const expected = [new Map<string, Record>(), new Map<string, Record>()];
  const games: Prisma.GameCreateManyInput[] = [];
  const parts: Prisma.GameParticipationCreateManyInput[] = [];
  for (let s = 0; s < 2; s++) {
    const seasonId = s === 0 ? ranked.id : relaxed.id;
    for (const p of players) expected[s].set(p.id, empty());
    for (let g = 0; g <= 60; g++) {
      const finished = g < 60;
      const winner = g % 3 === 0 ? Team.BLUE : Team.RED;
      const id = `navi-large-match-${s}-${g}`;
      const roster = Array.from(
        { length: 30 },
        (_, slot) => players[(g * 11 + slot + s * 7) % 300]
      );
      games.push({
        id,
        seasonId,
        finished,
        winner,
        startTime: new Date(Date.UTC(2026, 0, 1, g)),
        endTime: new Date(Date.UTC(2026, 0, 1, g + 1)),
        organiser: "fixture",
        host: "fixture",
        participantsIGNs: roster.map((p) => p.latestIGN),
        settings: {
          organiserBannedClasses: [],
          sharedCaptainBannedClasses: [],
          map: "CANYON1V1",
          modifiers: [],
          delayedBan: 0,
        },
        eloRated: s === 0,
        doubleElo: g % 5 === 0,
      });
      for (let slot = 0; slot < roster.length; slot++) {
        const p = roster[slot],
          team = slot < 15 ? Team.RED : Team.BLUE;
        const captain = slot === 0 || slot === 15;
        const mvp = slot === 1 || slot === 16;
        parts.push({
          playerId: p.id,
          gameId: id,
          seasonId,
          ignUsed: p.latestIGN,
          team,
          captain,
          mvp,
        });
        if (!finished) continue;
        const row = expected[s].get(p.id)!;
        if (team === winner) row.wins++;
        else row.losses++;
        if (captain) {
          row.captainGames++;
          if (team === winner) row.captainWins++;
        }
        if (mvp) row.mvps++;
      }
    }
    await db.playerStats.createMany({
      data: players.map((p) => {
        const r = expected[s].get(p.id)!;
        return {
          playerId: p.id,
          seasonId,
          wins: r.wins,
          losses: r.losses,
          elo: 1000 + r.wins - r.losses,
        };
      }),
    });
  }
  await db.game.createMany({ data: games });
  await db.gameParticipation.createMany({ data: parts });

  const target = players.find((p) => {
    const r = expected[0].get(p.id)!;
    return r.captainGames > 0 && r.captainWins === 0;
  })!;
  const caller = {
    guildId: "integration",
    discordUserId: target.discordSnowflake,
    verifyMembership: async () => ({ member: true, organiser: false }),
  };
  const read = async (args: object) =>
    (await executeAiTool(
      "get_statistical_ranking",
      JSON.stringify(args),
      caller
    )) as any;
  const rankedCaptains = [...expected[0].values()].filter(
    (r) => r.captainGames > 0
  );
  const targetExpected = expected[0].get(target.id)!;
  const ahead = rankedCaptains.filter(
    (r) =>
      r.captainWins * targetExpected.captainGames >
      targetExpected.captainWins * r.captainGames
  ).length;
  const tied = rankedCaptains.filter(
    (r) =>
      r.captainWins * targetExpected.captainGames ===
      targetExpected.captainWins * r.captainGames
  ).length;
  // Count actual application delegate calls without exposing Mongo queries or URLs.
  const originalStats = db.playerStats.groupBy;
  const originalParts = db.gameParticipation.groupBy;
  const started = Date.now();
  let statsQueries = 0,
    matchQueries = 0;
  let position: any;
  try {
    db.playerStats.groupBy = ((args: any) => {
      statsQueries++;
      return originalStats(args);
    }) as typeof originalStats;
    db.gameParticipation.groupBy = ((args: any) => {
      matchQueries++;
      return originalParts(args);
    }) as typeof originalParts;
    position = await read({
      metric: "captain_win_rate",
      scope: "season",
      season: 393,
      self: true,
    });
  } finally {
    db.playerStats.groupBy = originalStats;
    db.gameParticipation.groupBy = originalParts;
  }
  const duration = Date.now() - started;
  equal(
    [
      position.status,
      position.population,
      position.entries[0]?.rank,
      position.entries[0]?.tied,
      position.entries[0]?.numerator,
      position.entries[0]?.denominator,
    ],
    [
      "ok",
      rankedCaptains.length,
      ahead + 1,
      tied,
      targetExpected.captainWins,
      targetExpected.captainGames,
    ],
    "Captain rank across all eligible players and exact ties, unfinished excluded"
  );
  check(ahead > 10, "Fixture target sits beyond a top-ten shortlist");
  equal(
    [statsQueries, matchQueries],
    [1, 2],
    "One seasonal population and two grouped participation queries; no per-player reads"
  );
  console.log(
    `IT INFO Navi captain ranking players 303 participations ${parts.length} eligible ${rankedCaptains.length} grouped_reads ${statsQueries + matchQueries} duration_ms ${duration}`
  );

  const min = 5,
    max = 8;
  const eligible = [...expected[1].values()].filter(
    (r) => r.wins + r.losses >= min && r.wins + r.losses <= max
  );
  const mvp = await read({
    metric: "mvps",
    scope: "current",
    minGames: min,
    maxGames: max,
    limit: 10,
  });
  equal(
    [
      mvp.status,
      mvp.season,
      mvp.seasonType,
      mvp.population,
      mvp.entries.map((r: any) => r.value),
    ],
    [
      "ok",
      394,
      "RELAXED",
      eligible.length,
      eligible
        .map((r) => r.mvps)
        .sort((a, b) => b - a)
        .slice(0, 10),
    ],
    "Current Relaxed MVP population and filters"
  );

  const previous = await read({
    metric: "games",
    scope: "previous",
    self: true,
  });
  equal(
    [previous.status, previous.season, previous.entries[0]?.value],
    ["ok", 393, targetExpected.wins + targetExpected.losses],
    "Previous season exact"
  );
  const all = await read({ metric: "wins", scope: "career", self: true });
  equal(
    [all.status, all.entries[0]?.value],
    ["ok", expected[0].get(target.id)!.wins + expected[1].get(target.id)!.wins],
    "Career combines both types"
  );
  const rankedOnly = await read({
    metric: "wins",
    scope: "career",
    seasonType: "ranked",
    self: true,
  });
  equal(
    [rankedOnly.status, rankedOnly.entries[0]?.value],
    ["ok", targetExpected.wins],
    "Ranked career excludes Relaxed wins"
  );
  const relaxedOnly = await read({
    metric: "wins",
    scope: "career",
    seasonType: "relaxed",
    self: true,
  });
  equal(
    [relaxedOnly.status, relaxedOnly.entries[0]?.value],
    ["ok", expected[1].get(target.id)!.wins],
    "Relaxed career excludes Ranked wins"
  );
  const zero = await read({
    metric: "win_rate",
    scope: "season",
    season: 393,
    ign: players[302].latestIGN,
  });
  equal(
    [zero.status, zero.unranked[0]?.reason],
    ["not_eligible", "no_games"],
    "Zero game rows not eligible"
  );
  const noElo = await read({ metric: "elo", scope: "current" });
  equal(noElo.status, "unsupported", "Relaxed Elo cannot be substituted");
});
