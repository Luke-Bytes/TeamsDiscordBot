import { Team } from "@prisma/client";
import { buildSeasonRecapModel } from "../../src/logic/seasonRecap/model";
import { buildWrappedContext } from "../../src/logic/seasonRecap/wrappedContext";
import { verifiedRatings } from "../../src/logic/seasonRecap/wrappedRatings";
import { DEFAULT_SEASON_RECAP_THRESHOLDS } from "../../src/logic/seasonRecap/types";
import { assert, assertEqual } from "../framework/assert";
import { test } from "../framework/test";
import {
  generatePersonalSeasonWrappedFromData,
  PersonalSeasonWrappedResult,
} from "../../src/logic/seasonRecap/PersonalSeasonWrapped";
import {
  SeasonRecapData,
  SeasonRecapGame,
} from "../../src/logic/seasonRecap/SeasonRecap";

const base = new Date("2026-02-01T19:00:00.000Z");

function player(id: string, latestIGN: string) {
  return { id, latestIGN, discordSnowflake: `20000000000000000${id.length}` };
}

function game(
  idx: number,
  redIds: string[],
  blueIds: string[],
  winner: Team
): SeasonRecapGame {
  const start = new Date(base.getTime() + idx * 24 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 45 * 60 * 1000);
  return {
    id: `wrapped-game-${idx}`,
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
        mvp: id === "hero" && idx < 3,
        captain: id === "hero" && idx === 0,
        draftSlotPlacement: pos + 1,
        votedForAMVP: true,
        player: player(id, id),
      })),
      ...blueIds.map((id, pos) => ({
        playerId: id,
        ignUsed: id,
        team: Team.BLUE,
        mvp: id === "hero" && idx < 3,
        captain: false,
        draftSlotPlacement: redIds.length + pos + 1,
        votedForAMVP: pos !== 1,
        player: player(id, id),
      })),
    ],
  };
}

function fixture(): SeasonRecapData {
  const games = [
    game(0, ["hero", "buddy"], ["rival", "foil"], Team.RED),
    game(1, ["hero", "buddy"], ["rival", "foil"], Team.RED),
    game(2, ["rival", "foil"], ["hero", "buddy"], Team.BLUE),
    game(3, ["hero", "foil"], ["rival", "buddy"], Team.BLUE),
    game(4, ["hero", "buddy"], ["rival", "foil"], Team.RED),
  ];

  return {
    seasonNumber: 12,
    games,
    playerStats: [
      {
        playerId: "hero",
        elo: 1130,
        wins: 4,
        losses: 1,
        winStreak: 1,
        loseStreak: 0,
        biggestWinStreak: 3,
        biggestLosingStreak: 1,
        player: player("hero", "hero"),
      },
      {
        playerId: "buddy",
        elo: 1090,
        wins: 4,
        losses: 1,
        winStreak: 1,
        loseStreak: 0,
        biggestWinStreak: 3,
        biggestLosingStreak: 1,
        player: player("buddy", "buddy"),
      },
      {
        playerId: "rival",
        elo: 980,
        wins: 1,
        losses: 4,
        winStreak: 0,
        loseStreak: 1,
        biggestWinStreak: 1,
        biggestLosingStreak: 3,
        player: player("rival", "rival"),
      },
      {
        playerId: "foil",
        elo: 990,
        wins: 1,
        losses: 4,
        winStreak: 0,
        loseStreak: 1,
        biggestWinStreak: 1,
        biggestLosingStreak: 3,
        player: player("foil", "foil"),
      },
    ],
    histories: games.flatMap((g, gameIdx) =>
      g.gameParticipations.map((gp) => ({
        playerId: gp.playerId,
        gameId: g.id,
        elo:
          gp.playerId === "hero"
            ? 1000 + (gameIdx + 1) * 26
            : gp.playerId === "buddy"
              ? 1000 + (gameIdx + 1) * 18
              : 1000 - (gameIdx + 1) * 4,
        createdAt: new Date(g.endTime.getTime() + 1000),
      }))
    ),
  };
}

function output(result: PersonalSeasonWrappedResult) {
  return [
    result.title,
    result.description,
    ...result.fields.flatMap((field) => [field.name, field.value]),
    result.footer,
  ].join("\n");
}

test("personal season wrapped generates a compact player recap", () => {
  const result = generatePersonalSeasonWrappedFromData(fixture(), "hero");
  if (!result) throw new Error("Expected wrapped result");
  assertEqual(result.summary.games, 5, "Uses player game count");
  assert(result.summary.seasonType.length > 0, "Uses a season headline");

  const text = output(result);
  assert(text.includes("Season 12 Wrapped"), "Includes title");
  assert(text.includes("Season Vibe"), "Includes aesthetic vibe field");
  assert(text.includes("People Lore"), "Includes relationship section");
  assert(
    text.includes("Special Mentions"),
    "Includes special mentions section"
  );
  assert(
    /\*\*[^\n]+\*\*/.test(text),
    "Boldens wrapped card titles consistently"
  );
  if (text.includes("Best Duo") && text.includes("Cursed Duo")) {
    assert(
      text.indexOf("Best Duo") < text.indexOf("Cursed Duo"),
      "People lore should show best duo before cursed duo"
    );
  }
  assert(
    ["🌟", "🤝", "💔", "⚔️", "🐉", "💎", "🗺️", "🔥"].some((emoji) =>
      text.includes(emoji)
    ),
    "Includes aesthetic recap emojis"
  );
  assert(!text.includes("Generated by"), "Footer avoids generated-by copy");
  assert(!text.includes("\nRecord\n"), "Does not duplicate /stats record");
  assert(!text.includes("\nElo\n"), "Does not duplicate /stats Elo");
});

test("personal model retains full Elo context and exact target outcomes after corrections", () => {
  const data = fixture();
  const extra = game(5, ["buddy"], ["rival"], Team.BLUE);
  data.games.push(
    extra,
    game(6, ["hero", "buddy"], ["rival", "foil"], Team.RED)
  );
  data.histories.push({
    playerId: "rival",
    gameId: extra.id,
    elo: 1400,
    createdAt: extra.endTime,
  });
  data.playerStats[1].elo = data.playerStats[0].elo;
  for (const corrected of [false, true]) {
    if (corrected) {
      extra.winner = Team.RED;
      data.histories[data.histories.length - 1].elo = 900;
      data.games[6].winner = Team.BLUE;
    }
    const full = buildSeasonRecapModel(
      data.games,
      data.histories,
      DEFAULT_SEASON_RECAP_THRESHOLDS
    );
    const personal = buildSeasonRecapModel(
      data.games,
      data.histories,
      DEFAULT_SEASON_RECAP_THRESHOLDS,
      "hero"
    );
    assertEqual(
      JSON.stringify([...personal.gameContexts]),
      JSON.stringify([...full.gameContexts]),
      "All team contexts match"
    );
    assertEqual(
      JSON.stringify(personal.outcomesByPlayer.get("hero")),
      JSON.stringify(full.outcomesByPlayer.get("hero")),
      "Target outcomes match the full model"
    );
    assertEqual(
      personal.outcomesByPlayer.size,
      1,
      "No other player outcomes are allocated"
    );
    const wrapped = generatePersonalSeasonWrappedFromData(data, "hero");
    assertEqual(
      wrapped?.summary.rank,
      null,
      "Contradictory or incomplete rating data cannot establish a rank"
    );
  }
});

test("personal season wrapped returns null for missing or inactive stats", () => {
  const data = fixture();
  assertEqual(
    generatePersonalSeasonWrappedFromData(data, "missing"),
    null,
    "Missing player has no wrapped result"
  );
  data.playerStats.push({
    playerId: "inactive",
    elo: 1000,
    wins: 0,
    losses: 0,
    winStreak: 0,
    loseStreak: 0,
    biggestWinStreak: 0,
    biggestLosingStreak: 0,
    player: player("inactive", "inactive"),
  });
  assertEqual(
    generatePersonalSeasonWrappedFromData(data, "inactive"),
    null,
    "Zero-game player has no wrapped result"
  );
});

test("personal season wrapped output avoids raw ids and Discord mentions", () => {
  const result = generatePersonalSeasonWrappedFromData(fixture(), "hero");
  if (!result) throw new Error("Expected wrapped result");

  const text = output(result);
  assert(!text.includes("<@"), "Should not mention Discord users");
  assert(!text.includes("wrapped-game-"), "Should not expose raw game ids");
});

test("personal season wrapped includes map and matchup lore but excludes ambiguous drafts", () => {
  const result = generatePersonalSeasonWrappedFromData(fixture(), "hero");
  if (!result) throw new Error("Expected wrapped result");

  const text = fullOutput(result);
  assert(
    text.includes("Favourite Matchup"),
    "Recurring head-to-head lore should appear"
  );
  assert(
    text.includes("Map Master"),
    "Three known map wins establish map lore"
  );
  assert(
    !text.includes("First-Pick Pressure") && !text.includes("Last-Pick Lore"),
    "Legacy global-looking slots and missing captains cannot establish draft positions"
  );
});

function fullOutput(result: PersonalSeasonWrappedResult) {
  return [
    output(result),
    ...result.pages.flatMap((p) => p.fields.flatMap((f) => [f.name, f.value])),
  ].join("\n");
}

function requireWrapped(data: SeasonRecapData, id = "hero") {
  const result = generatePersonalSeasonWrappedFromData(data, id);
  if (!result) throw new Error("Expected wrapped result");
  return result;
}

test("Wrapped reconciles outcomes and duplicate participation against conflicting aggregate stats", () => {
  const data = fixture();
  data.playerStats[0].wins = 99;
  data.playerStats[0].losses = 99;
  data.games[0].gameParticipations.push({
    ...data.games[0].gameParticipations[0],
  });
  const result = requireWrapped(data);
  assertEqual(
    result.summary.games,
    5,
    "Exact duplicate participation does not inflate games"
  );
  assertEqual(result.summary.wins, 4, "Uses verified saved wins");
  assertEqual(result.summary.losses, 1, "Uses verified saved losses");
  assertEqual(result.summary.winRate, 0.8, "Numerator and denominator agree");
  assert(
    !fullOutput(result).includes("99W"),
    "No aggregate-derived win claims"
  );
  data.games[0].winner = Team.BLUE;
  const corrected = requireWrapped(data);
  assertEqual(
    corrected.summary.wins,
    3,
    "New invocation reflects winner correction"
  );
  assertEqual(corrected.summary.losses, 2, "New invocation reflects losses");
});

test("Wrapped rejects conflicting teams, invalid winners and unfinished matches", () => {
  const data = fixture();
  data.games[0].gameParticipations.push({
    ...data.games[0].gameParticipations[0],
    team: Team.BLUE,
  });
  data.games[1].winner = "UNDECIDED" as Team;
  data.games[2].finished = false;
  const result = requireWrapped(data);
  assertEqual(
    result.summary.games,
    2,
    "Only defensible finished matches count"
  );
  const text = fullOutput(result);
  assert(
    !text.includes("Cursed Duo"),
    "Two games cannot establish a cursed duo"
  );
  assert(!text.includes("Nemesis"), "Two games cannot establish a rivalry");
  assert(
    !text.includes("Day One"),
    "Incomplete coverage cannot establish opening game"
  );
});

test("Wrapped trios and names are stable under input shuffles", () => {
  const data = fixture();
  for (const g of data.games) {
    const target = g.gameParticipations.find((p) => p.playerId === "hero")!;
    g.gameParticipations.push({
      ...target,
      playerId: "third",
      player: player("third", "Third"),
    });
  }
  data.playerStats[0].player = player("hero", "New_IGN");
  const original = requireWrapped(data);
  assert(
    fullOutput(original).includes("Dream Team"),
    "Target and every teammate pair can form a recurring trio"
  );
  data.games.reverse();
  for (const g of data.games) g.gameParticipations.reverse();
  data.histories.reverse();
  const shuffled = requireWrapped(data);
  assertEqual(
    JSON.stringify(shuffled),
    JSON.stringify(original),
    "Input and roster order do not change output"
  );
  assertEqual(
    shuffled.playerName,
    "New\\_IGN",
    "Uses current known identity rather than historical IGN"
  );
});

test("Wrapped validates per-team draft slots across formats, team sizes and replacements", () => {
  const data = fixture();
  data.games = Array.from({ length: 6 }, (_, i) => {
    const g = game(
      i,
      ["redCaptain", "hero", "teammate"],
      ["blueCaptain", "opponent", "other", "fourth"],
      Team.RED
    );
    g.type = i % 2 ? "SNAKE_DRAFT" : "DRAFT";
    for (const team of [Team.RED, Team.BLUE]) {
      const members = g.gameParticipations.filter((p) => p.team === team);
      members.forEach((p, j) => {
        p.captain = j === 0;
        p.draftSlotPlacement = j === 0 ? null : j;
      });
    }
    // Same within-team slot on opposite teams is legitimate.
    return g;
  });
  const result = requireWrapped(data);
  const text = fullOutput(result);
  assert(
    text.includes("Captain's Favourite"),
    "Complete early slot observations qualify"
  );
  assert(
    text.includes("6 of 6 valid drafts"),
    "Uses eligible draft denominator"
  );
  assert(
    text.includes("First-Pick Pressure"),
    "First slot on own team is recognised"
  );
  assert(!text.includes("first overall"), "Never claims global draft order");
  data.games[0].gameParticipations.find(
    (p) => p.playerId === "hero"
  )!.draftSlotPlacement = null;
  data.games[1].type = "RANDOMISED";
  assert(
    !fullOutput(requireWrapped(data)).includes("First-Pick Pressure"),
    "Missing slots and unsupported draft format reduce sample below threshold"
  );
});

test("Wrapped map and modifier coverage excludes unknowns and deduplicates non-default selections", () => {
  const data = fixture();
  data.games[0].settings!.map = "UNKNOWN";
  data.games[1].settings!.map = null;
  for (const g of data.games)
    g.settings!.modifiers = [
      { category: "Swapper", name: "Disabled" },
      { category: "Swapper", name: "Enabled" },
      { category: "Swapper", name: "Enabled" },
      { category: "fake", name: "fake" },
    ];
  data.games[0].scenarioId = "masked-draft";
  data.games[1].scenarioId = "unknown";
  const text = fullOutput(requireWrapped(data));
  assert(
    text.includes("3 games with known maps"),
    "Known map denominator excludes missing and invalid maps"
  );
  assert(
    text.includes("Swapper: Enabled appeared in 5 recorded games"),
    "Duplicate modifier records count once per game"
  );
  assert(!text.includes("Swapper: Disabled"), "Default modifier is excluded");
  assert(
    text.includes("1 distinct recognised public scenarios"),
    "Only recognised public scenario IDs count"
  );
});

test("Wrapped distinguishes personal form, community streaks and ballot coverage", () => {
  const data = fixture();
  data.games = Array.from({ length: 10 }, (_, i) =>
    game(i, ["hero", "buddy"], ["rival", "foil"], i < 5 ? Team.BLUE : Team.RED)
  );
  data.games.splice(5, 0, game(20, ["other"], ["another"], Team.BLUE));
  data.games[5].startTime = new Date(data.games[4].endTime.getTime() + 1000);
  data.games[5].endTime = new Date(data.games[4].endTime.getTime() + 2000);
  for (const g of data.games) g.ballotCoverage = false;
  const text = fullOutput(requireWrapped(data));
  assert(
    text.includes("5 consecutive personal wins"),
    "Personal winning streak uses saved outcomes"
  );
  assert(
    text.includes("5 consecutive saved community games"),
    "Attendance streak is interrupted by a missed game"
  );
  assert(
    text.includes("First 5 personal games: 0W–5L; last 5: 5W–0L"),
    "Form compares equal-sized personal portions"
  );
  assert(
    !text.includes("Ballot Regular"),
    "Legacy missing coverage cannot produce a ballot rate"
  );
  for (const g of data.games
    .filter((g) => g.id !== "wrapped-game-20")
    .slice(0, 5))
    g.ballotCoverage = true;
  const modern = fullOutput(requireWrapped(data));
  assert(
    modern.includes("5 of 5 games with verified ballot coverage"),
    "Ballot denominator includes only verified observations"
  );
});

test("Wrapped only compares rating checkpoints with reliable eligibility and final consistency", () => {
  const data = fixture();
  data.seasonType = "RANKED";
  data.games = Array.from({ length: 4 }, (_, i) =>
    game(
      i,
      ["hero", "buddy"],
      ["rival", "foil"],
      i === 0 ? Team.BLUE : Team.RED
    )
  );
  // A complete first rated checkpoint anchors the later rated game; the
  // explicit unrated middle game preserves it without an Elo history row.
  data.games.forEach((g, i) => {
    g.eloRated = i !== 1;
    g.doubleElo = i === 2;
  });
  data.histories = data.games
    .filter((g) => g.eloRated)
    .flatMap((g, i) =>
      g.gameParticipations.map((p) => ({
        playerId: p.playerId,
        gameId: g.id,
        elo: p.team === Team.RED ? [900, 950, 980][i] : [1100, 1050, 980][i],
        createdAt: g.endTime,
      }))
    );
  for (const s of data.playerStats) {
    const own = data.games.map((g) => ({
      g,
      p: g.gameParticipations.find((p) => p.playerId === s.playerId)!,
    }));
    s.wins = own.filter(({ g, p }) => p.team === g.winner).length;
    s.losses = own.length - s.wins;
    s.elo = 980;
  }
  const verified = requireWrapped(data);
  const text = fullOutput(verified);
  assertEqual(
    verified.summary.rank,
    1,
    "Tied, verified Elo uses competition rank"
  );
  assert(
    text.includes("200 more Elo"),
    "Unrated gap retains actual prior checkpoint"
  );
  assert(
    text.includes("Mountain Climber"),
    "Verified low followed by a higher checkpoint qualifies"
  );
  assert(
    text.includes("Double Trouble"),
    "Verified rated double-Elo win is recorded"
  );
  data.games[1].eloRated = null;
  assert(
    !fullOutput(requireWrapped(data)).includes("200 more Elo"),
    "Ambiguous game invalidates the pre-game checkpoint chain"
  );
  data.histories.push({ ...data.histories[0] });
  assert(
    !fullOutput(requireWrapped(data)).includes("Mountain Climber"),
    "Duplicate checkpoint cannot establish a low"
  );
  data.seasonType = "RELAXED";
  const relaxed = requireWrapped(data);
  assertEqual(relaxed.summary.rank, null, "Relaxed seasons have no rank");
  assert(
    !/Upset Artist|Mountain Climber|Double Trouble|Balanced Battle/.test(
      fullOutput(relaxed)
    ),
    "Relaxed season suppresses all rating awards"
  );
});

test("Wrapped uses the guaranteed seasonal Elo baseline but never resets after a gap", () => {
  const data = fixture();
  data.seasonType = "RANKED";
  data.games = [
    game(0, ["hero"], ["rival"], Team.BLUE),
    game(1, ["hero", "buddy"], ["rival", "foil"], Team.RED),
    game(2, ["hero", "buddy"], ["rival", "foil"], Team.RED),
    game(3, ["hero", "buddy"], ["rival", "foil"], Team.RED),
  ];
  data.games.forEach((g, i) => {
    g.eloRated = i !== 1;
  });
  data.histories = data.games
    .filter((g) => g.eloRated)
    .flatMap((g) =>
      g.gameParticipations.map((p) => ({
        gameId: g.id,
        playerId: p.playerId,
        elo:
          g.id === data.games[0].id
            ? p.team === Team.RED
              ? 970
              : 1030
            : p.team === Team.RED
              ? 1030
              : 970,
        createdAt: g.endTime,
      }))
    );
  for (const s of data.playerStats) {
    const own = data.games.filter((g) =>
      g.gameParticipations.some((p) => p.playerId === s.playerId)
    );
    s.wins = own.filter(
      (g) =>
        g.gameParticipations.find((p) => p.playerId === s.playerId)!.team ===
        g.winner
    ).length;
    s.losses = own.length - s.wins;
    s.elo = data.histories.filter((h) => h.playerId === s.playerId).at(-1)!.elo;
  }
  const calculate = () => verifiedRatings(buildWrappedContext(data, "hero"));
  const verified = calculate();
  assertEqual(
    verified.matchRatings.get(data.games[0].id)?.gap,
    0,
    "Opening rated match starts at equal Elo"
  );
  assertEqual(
    verified.matchRatings.get(data.games[2].id)?.gap,
    30,
    "Late entrants retain 1,000 through an explicit unrated game"
  );
  assertEqual(
    verified.recovery.low,
    970,
    "Starting Elo establishes a real 30 Elo decline"
  );
  assertEqual(
    verified.recovery.high,
    1030,
    "Later checkpoint establishes recovery"
  );
  data.games[1].eloRated = null;
  const ambiguous = calculate();
  assert(
    !ambiguous.matchRatings.has(data.games[2].id),
    "Missing eligibility never restores the starting Elo"
  );
  assert(
    ambiguous.matchRatings.has(data.games[3].id),
    "A complete checkpoint re-anchors the next match"
  );
  assertEqual(
    ambiguous.recovery.high,
    0,
    "Recovery cannot bridge an ambiguous game"
  );
});

test("Wrapped sparse results and malformed optional timestamps remain usable and bounded", () => {
  const data = fixture();
  data.games = [data.games[0]];
  data.games[0].startTime = new Date(NaN);
  data.games[0].endTime = new Date(NaN);
  data.games[0].settings = null;
  data.games[0].gameParticipations[0].mvp = false;
  data.playerStats[0].player = player("hero", "<@123>_hero");
  const result = requireWrapped(data);
  const text = fullOutput(result);
  assertEqual(
    result.summary.games,
    1,
    "Missing optional date does not erase participation"
  );
  assert(!text.includes("<@"), "Suppresses mention syntax everywhere");
  assert(
    !text.includes("Cursed Duo") && !text.includes("Home Turf"),
    "No fabricated or trivial comparison"
  );
  assert(result.fields.length <= 4, "Sparse recap is compact");
});

test("Wrapped synthetic 300-game 60-player season stays deterministic and within embed limits", () => {
  const data = fixture();
  const ids = ["hero", ...Array.from({ length: 59 }, (_, i) => "P" + i)];
  data.games = Array.from({ length: 300 }, (_, i) => {
    const others = ids.slice(1);
    const shift = i % others.length;
    const rotated = [...others.slice(shift), ...others.slice(0, shift)];
    return game(
      i,
      ["hero", ...rotated.slice(0, 29)],
      rotated.slice(29),
      i % 4 ? Team.RED : Team.BLUE
    );
  });
  data.histories = [];
  const start = performance.now();
  const result = requireWrapped(data);
  const elapsed = performance.now() - start;
  assertEqual(result.summary.games, 300, "All target games remain available");
  assertEqual(result.summary.wins, 225, "Large-season result is correct");
  assertEqual(result.pages.length, 4, "Rich recap exposes four detail pages");
  for (const fields of [result.fields, ...result.pages.map((p) => p.fields)]) {
    assert(fields.length <= 25, "Discord field-count limit");
    assert(
      fields.every((f) => f.name.length <= 256 && f.value.length <= 1024),
      "Discord per-field limits"
    );
    assert(
      fields.reduce((n, f) => n + f.name.length + f.value.length, 0) +
        result.title.length +
        result.description.length +
        result.footer.length +
        32 <=
        6000,
      "Discord aggregate embed limit"
    );
  }
  console.log(
    "Wrapped synthetic 300 × 60 season: " + Math.round(elapsed) + " ms"
  );
});
