import { Team } from "@prisma/client";
import { assert } from "../framework/assert";
import { test } from "../framework/test";
import {
  generateSeasonRecapFromData,
  loadSeasonRecapData,
  SeasonRecapData,
  SeasonRecapGame,
} from "../../src/logic/seasonRecap/SeasonRecap";
import { prismaClient } from "../../src/database/prismaClient";
import {
  formatSection,
  prefixRows,
  splitDiscordBlocks,
} from "../../src/logic/seasonRecap/formatting";

const base = new Date("2026-01-01T19:00:00.000Z");

function player(id: string, latestIGN: string) {
  return { id, latestIGN, discordSnowflake: `10000000000000000${id.length}` };
}

function game(
  idx: number,
  redIds: string[],
  blueIds: string[],
  winner: Team,
  opts: Partial<SeasonRecapGame> = {}
): SeasonRecapGame {
  const start = new Date(base.getTime() + idx * 24 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + (45 + idx * 5) * 60 * 1000);
  return {
    id: `game-${idx}`,
    finished: true,
    startTime: start,
    endTime: end,
    winner,
    type: "DRAFT",
    doubleElo: false,
    organiser: "Org",
    host: "Host",
    settings: {
      map: idx % 2 === 0 ? "DUELSTAL" : "CANYON1V1",
      organiserBannedClasses: idx > 2 ? ["SCOUT"] : ["SWAPPER"],
      sharedCaptainBannedClasses: [],
      nonSharedCaptainBannedClasses: { RED: [], BLUE: [] },
      modifiers: idx > 3 ? [{ category: "Pace", name: "Fast Iron" }] : [],
    },
    gameParticipations: [
      ...redIds.map((id, pos) => ({
        playerId: id,
        ignUsed: id,
        team: Team.RED,
        mvp: (id === "steady" && idx <= 3) || id === "onegame",
        captain: pos === 0,
        draftSlotPlacement: pos + 1,
        votedForAMVP: id === "steady" || id === "buddy",
        player: player(id, id),
      })),
      ...blueIds.map((id, pos) => ({
        playerId: id,
        ignUsed: id,
        team: Team.BLUE,
        mvp: id === "onegame",
        captain: pos === 0,
        draftSlotPlacement: redIds.length + pos + 1,
        votedForAMVP: id === "steady",
        player: player(id, id),
      })),
    ],
    ...opts,
  };
}

function fixture(): SeasonRecapData {
  const games = [
    game(0, ["steady", "buddy"], ["rival", "foil"], Team.RED),
    game(1, ["steady", "buddy"], ["rival", "foil"], Team.RED),
    game(2, ["steady", "buddy"], ["rival", "foil"], Team.RED),
    game(3, ["steady", "buddy"], ["rival", "foil"], Team.BLUE),
    game(4, ["steady", "buddy"], ["rival", "foil"], Team.RED),
    game(5, ["onegame", "foil"], ["steady", "buddy"], Team.RED),
  ];

  return {
    seasonNumber: 9,
    games,
    playerStats: [
      {
        playerId: "steady",
        elo: 1120,
        wins: 5,
        losses: 1,
        winStreak: 1,
        loseStreak: 0,
        biggestWinStreak: 3,
        biggestLosingStreak: 1,
        player: player("steady", "steady"),
      },
      {
        playerId: "buddy",
        elo: 1100,
        wins: 4,
        losses: 2,
        winStreak: 0,
        loseStreak: 1,
        biggestWinStreak: 3,
        biggestLosingStreak: 1,
        player: player("buddy", "buddy"),
      },
      {
        playerId: "rival",
        elo: 930,
        wins: 1,
        losses: 4,
        winStreak: 0,
        loseStreak: 2,
        biggestWinStreak: 1,
        biggestLosingStreak: 3,
        player: player("rival", "rival"),
      },
      {
        playerId: "foil",
        elo: 960,
        wins: 2,
        losses: 4,
        winStreak: 1,
        loseStreak: 0,
        biggestWinStreak: 1,
        biggestLosingStreak: 3,
        player: player("foil", "foil"),
      },
      {
        playerId: "onegame",
        elo: 1030,
        wins: 1,
        losses: 0,
        winStreak: 1,
        loseStreak: 0,
        biggestWinStreak: 1,
        biggestLosingStreak: 0,
        player: player("onegame", "onegame"),
      },
    ],
    histories: games.flatMap((g, gameIdx) =>
      g.gameParticipations.map((gp) => ({
        playerId: gp.playerId,
        gameId: g.id,
        elo:
          gp.playerId === "steady"
            ? 1000 + (gameIdx + 1) * 20
            : gp.playerId === "buddy"
              ? 1000 + (gameIdx + 1) * 15
              : 1000 - (gameIdx + 1) * 10,
        createdAt: new Date(g.endTime.getTime() + 1000),
      }))
    ),
  };
}

function richGame(
  idx: number,
  redIds: string[],
  blueIds: string[],
  winner: Team
): SeasonRecapGame {
  const start = new Date(base.getTime() + idx * 24 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 40 * 60 * 1000);
  return {
    id: `rich-${idx}`,
    finished: true,
    startTime: start,
    endTime: end,
    winner,
    type: "DRAFT",
    doubleElo: false,
    organiser: "Org",
    host: "Host",
    settings: {
      map: idx % 2 === 0 ? "DUELSTAL" : "CANYON1V1",
      organiserBannedClasses: [],
      sharedCaptainBannedClasses: [],
      nonSharedCaptainBannedClasses: { RED: [], BLUE: [] },
      modifiers: [],
    },
    gameParticipations: [
      ...redIds.map((id, pos) => ({
        playerId: id,
        ignUsed: id,
        team: Team.RED,
        mvp: id === "anchor" && idx === 2,
        captain: pos === 0,
        draftSlotPlacement: pos + 1,
        votedForAMVP: pos !== 2,
        player: player(id, id),
      })),
      ...blueIds.map((id, pos) => ({
        playerId: id,
        ignUsed: id,
        team: Team.BLUE,
        mvp: id === "late1" && idx === 0,
        captain: pos === 0,
        draftSlotPlacement: redIds.length + pos + 1,
        votedForAMVP: pos !== 2,
        player: player(id, id),
      })),
    ],
  };
}

function richFixture(): SeasonRecapData {
  const games = [
    richGame(
      0,
      ["early1", "early2", "anchor"],
      ["late1", "late2", "late3"],
      Team.BLUE
    ),
    richGame(
      1,
      ["early1", "early2", "anchor"],
      ["late1", "late2", "late3"],
      Team.BLUE
    ),
    richGame(
      2,
      ["early1", "early2", "anchor"],
      ["late1", "late2", "late3"],
      Team.RED
    ),
    richGame(
      3,
      ["early1", "early2", "anchor"],
      ["late1", "late2", "late3"],
      Team.BLUE
    ),
  ];

  return {
    seasonNumber: 10,
    games,
    playerStats: [
      {
        playerId: "early1",
        elo: 1060,
        wins: 1,
        losses: 3,
        winStreak: 0,
        loseStreak: 0,
        biggestWinStreak: 1,
        biggestLosingStreak: 3,
        player: player("early1", "early1"),
      },
      {
        playerId: "early2",
        elo: 1040,
        wins: 1,
        losses: 3,
        winStreak: 0,
        loseStreak: 0,
        biggestWinStreak: 1,
        biggestLosingStreak: 3,
        player: player("early2", "early2"),
      },
      {
        playerId: "anchor",
        elo: 1010,
        wins: 1,
        losses: 3,
        winStreak: 0,
        loseStreak: 0,
        biggestWinStreak: 1,
        biggestLosingStreak: 3,
        player: player("anchor", "anchor"),
      },
      {
        playerId: "late1",
        elo: 1090,
        wins: 3,
        losses: 1,
        winStreak: 0,
        loseStreak: 0,
        biggestWinStreak: 3,
        biggestLosingStreak: 1,
        player: player("late1", "late1"),
      },
      {
        playerId: "late2",
        elo: 1110,
        wins: 3,
        losses: 1,
        winStreak: 0,
        loseStreak: 0,
        biggestWinStreak: 3,
        biggestLosingStreak: 1,
        player: player("late2", "late2"),
      },
      {
        playerId: "late3",
        elo: 1130,
        wins: 3,
        losses: 1,
        winStreak: 0,
        loseStreak: 0,
        biggestWinStreak: 3,
        biggestLosingStreak: 1,
        player: player("late3", "late3"),
      },
    ],
    histories: games.flatMap((g, gameIdx) =>
      g.gameParticipations.map((gp) => ({
        playerId: gp.playerId,
        gameId: g.id,
        elo: gp.playerId.startsWith("late")
          ? 1000 + gameIdx * 25 + 30
          : gp.playerId.startsWith("early")
            ? 1000 - gameIdx * 20
            : 1000 + (gameIdx % 2 === 0 ? 10 : -10),
        createdAt: new Date(g.endTime.getTime() + 1000),
      }))
    ),
  };
}

test("season recap keeps Discord blocks under the configured limit", () => {
  const result = generateSeasonRecapFromData(fixture(), {
    maxBlockLength: 500,
    thresholds: { minPlayerSeasonShare: 0 },
  });

  assert(result.blocks.length > 1, "small max length should split blocks");
  assert(
    result.blocks.every((block) => block.length <= 500),
    "all blocks should stay under max length"
  );
  assert(
    result.blocks.every((block) => !/_\d+\/\d+_$/.test(block)),
    "split blocks should not include page number footers"
  );
});

test("season recap excludes one-game wonders from rate insights", () => {
  const result = generateSeasonRecapFromData(fixture(), {
    thresholds: {
      minPlayerGames: 3,
      minPlayerSeasonShare: 0,
      minMvpGames: 3,
    },
  });
  const output = result.blocks.join("\n");

  assert(output.includes("steady: 66.7%"), "qualified MVP rate should appear");
  assert(
    !output.includes("onegame: 100.0%"),
    "single-game MVP rate should not be treated as insight"
  );
});

test("season recap output avoids raw ids and Discord mentions", () => {
  const result = generateSeasonRecapFromData(fixture(), {
    thresholds: { minPlayerSeasonShare: 0 },
  });
  const output = result.blocks.join("\n");

  assert(!output.includes("<@"), "recap should not mention Discord users");
  assert(!output.includes("game-"), "recap should not expose raw game ids");
});

test("season recap loader tolerates orphaned game participation players", async () => {
  const originalSeason = (prismaClient as any).season;
  const originalGame = (prismaClient as any).game;
  const originalPlayer = (prismaClient as any).player;
  const originalPlayerStats = (prismaClient as any).playerStats;
  const originalEloHistory = (prismaClient as any).eloHistory;
  const originalRunCommandRaw = (prismaClient as any).$runCommandRaw;

  (prismaClient as any).season = {
    findUnique: async () => ({ id: "season-3", number: 3 }),
  };
  (prismaClient as any).game = {
    findMany: async () => [
      {
        id: "game-1",
        finished: true,
        startTime: new Date("2026-01-01T19:00:00.000Z"),
        endTime: new Date("2026-01-01T20:00:00.000Z"),
        settings: {},
        winner: Team.RED,
        type: "DRAFT",
        doubleElo: false,
        gameParticipations: [
          {
            playerId: "present",
            ignUsed: "Present",
            team: Team.RED,
            mvp: false,
            captain: false,
            draftSlotPlacement: 1,
            votedForAMVP: true,
          },
          {
            playerId: "missing",
            ignUsed: "MissingHistoricalIgn",
            team: Team.BLUE,
            mvp: false,
            captain: false,
            draftSlotPlacement: 2,
            votedForAMVP: false,
          },
        ],
      },
    ],
  };
  let identityReads = 0;
  let supportReads = 0;
  const stats = [{ playerId: "present", player: player("present", "Renamed") }];
  (prismaClient as any).player = {
    findMany: async ({ where }: any) => {
      identityReads++;
      assert(
        where.id.in.join() === "missing",
        "Only identities missing from the stats relation are requested"
      );
      return [];
    },
  };
  (prismaClient as any).playerStats = {
    findMany: async ({ select }: any) => {
      assert(select.player && !select.createdAt, "Only recap fields are read");
      return stats;
    },
  };
  (prismaClient as any).eloHistory = { findMany: async () => [] };
  (prismaClient as any).$runCommandRaw = async () => {
    supportReads++;
    return { cursor: { firstBatch: [] } };
  };

  try {
    const data = await loadSeasonRecapData(3);
    const missing = data.games[0].gameParticipations.find(
      (gp) => gp.playerId === "missing"
    );

    assert(
      missing?.player === null,
      "Orphaned participation keeps null player"
    );
    assert(
      missing?.ignUsed === "MissingHistoricalIgn",
      "Orphaned participation still keeps historical IGN"
    );
    assert(
      data.games[0].gameParticipations[0].player?.latestIGN === "Renamed" &&
        data.games[0].gameParticipations[0].ignUsed === "Present",
      "Current identity is reused without replacing the historical IGN"
    );
    assert(
      identityReads === 1 && supportReads === 1,
      "Recap reads missing identities and support once"
    );
    stats.push({ playerId: "missing", player: player("missing", "Restored") });
    stats[0].player.latestIGN = "Corrected";
    const fresh = await loadSeasonRecapData(3, { includeGameSupport: false });
    assert(
      identityReads === 1 && supportReads === 1,
      "No redundant identity or support query for Wrapped"
    );
    assert(
      fresh.games[0].gameParticipations[0].player?.latestIGN === "Corrected" &&
        fresh.games[0].gameParticipations[1].player?.latestIGN === "Restored",
      "A later load sees identity corrections and restored records"
    );
  } finally {
    (prismaClient as any).season = originalSeason;
    (prismaClient as any).game = originalGame;
    (prismaClient as any).player = originalPlayer;
    (prismaClient as any).playerStats = originalPlayerStats;
    (prismaClient as any).eloHistory = originalEloHistory;
    (prismaClient as any).$runCommandRaw = originalRunCommandRaw;
  }
});

test("season recap splits long sections without leaving headings behind", () => {
  const text = formatSection({
    title: "Highlights",
    lines: [
      ...prefixRows("First group", ["A".repeat(70)]),
      ...prefixRows("Second group", ["B".repeat(70)]),
    ],
  });
  const blocks = splitDiscordBlocks(text, 130);
  assert(
    blocks.length > 1 && blocks.every((block) => block.length <= 130),
    "Sections split within the message limit"
  );
  assert(
    blocks.every((block) => !/(?:^|\n)(?:## .+|\*\*[^\n]+\*\*)$/.test(block)),
    "A heading never ends a message without its result"
  );
  assert(
    splitDiscordBlocks("x".repeat(300), 130).every(
      (block) => block.length <= 130
    ),
    "Even exceptionally long rows stay within the limit"
  );
});

test("season recap only counts Elo recovery after dropping below threshold", () => {
  const data = fixture();
  data.histories = data.histories.map((history) => {
    if (history.playerId !== "foil") return history;
    const gameIndex = Number(history.gameId.replace("game-", ""));
    const recoveredEloByGame = [930, 940, 955, 970, 980, 990];
    return { ...history, elo: recoveredEloByGame[gameIndex] ?? history.elo };
  });

  const result = generateSeasonRecapFromData(data, {
    thresholds: { minPlayerGames: 3, minPlayerSeasonShare: 0 },
  });
  const output = result.blocks.join("\n");

  assert(
    output.includes("Biggest Elo Recoveries After Dropping Below 950"),
    "recovery label should show the threshold"
  );
  assert(
    output.includes("foil: +60 from season low (930"),
    "below-threshold recovery should appear"
  );
  assert(
    !output.includes("steady: +120 from season low (1000"),
    "normal climb from starting Elo should not count as recovery"
  );
});

test("season recap includes most-voted games and MVP turnout", () => {
  const result = generateSeasonRecapFromData(richFixture(), {
    thresholds: { minPlayerSeasonShare: 0 },
  });
  const output = result.blocks.join("\n");

  assert(output.includes("🗳️ MVP Voting"), "MVP voting section should appear");
  assert(output.includes("Most Voted Games"), "most-voted games should appear");
  assert(
    output.includes("Average MVP Ballot Turnout"),
    "average ballot turnout should appear"
  );
});
