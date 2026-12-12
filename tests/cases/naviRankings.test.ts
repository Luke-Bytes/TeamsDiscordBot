import { test } from "../framework/test";
import { assert } from "../framework/assert";
import { executeAiTool, AiToolDenied } from "../../src/ai/AiTools";
import {
  autoReadsForAsk,
  standalonePlayerCandidate,
} from "../../src/ai/AiAutoReads";
import { answerAiQuestion } from "../../src/ai/AiAssistant";
import { prismaClient } from "../../src/database/prismaClient";
import { NaviTrace } from "../../src/ai/NaviTrace";

const caller = {
  guildId: "guild",
  discordUserId: "verified-caller",
  verifyMembership: async () => ({ member: true, organiser: false }),
};
const run = async (args: object) =>
  (await executeAiTool(
    "get_statistical_ranking",
    JSON.stringify(args),
    caller
  )) as any;

test("Navi ranking intent preserves metric, identity, timeframe and exact filters", () => {
  const examples: Array<[string, object]> = [
    [
      "who has the lowest captain winrate?",
      { metric: "captain_win_rate", direction: "ascending", limit: 1 },
    ],
    ["top 10 players by MVPs", { metric: "mvps", limit: 10 }],
    [
      "where am i ranked for captain wins",
      { metric: "captain_wins", self: true },
    ],
    [
      "where does SmallSpoon rank for winrate",
      { metric: "win_rate", ign: "SmallSpoon" },
    ],
    [
      "top 5 winrates with at least 30 games",
      { metric: "win_rate", limit: 5, minGames: 30 },
    ],
    ["who has the most MVPs this season", { metric: "mvps", scope: "current" }],
    [
      "compare my captain record to Deshigh",
      { metric: "captain_win_rate", self: true, compareIgn: "Deshigh" },
    ],
    [
      "who had the most wins in Season 6",
      { metric: "wins", scope: "season", season: 6 },
    ],
    [
      "top 5 captains by wins this season",
      { metric: "captain_wins", scope: "current", limit: 5 },
    ],
    ["top 5 captains by games", { metric: "captain_games", limit: 5 }],
    [
      "top 10 at win rate with fewer than 20 games in ranked seasons",
      { metric: "win_rate", maxGames: 19, seasonType: "ranked" },
    ],
    [
      "what position is backmobe in for games played",
      { metric: "games", ign: "backmobe" },
    ],
    [
      "highest captain win rate with at least 10 captain games",
      { metric: "captain_win_rate", minCaptainGames: 10 },
    ],
  ];
  for (const [q, expected] of examples) {
    const read = autoReadsForAsk(q)[0];
    assert(read?.name === "get_statistical_ranking", q);
    const args = JSON.parse(read.arguments);
    assert(
      Object.entries(expected).every(([k, v]) => args[k] === v),
      q + ": " + read.arguments
    );
  }
  for (const q of [
    "who has highest recorded Elo",
    "top 5 MVPs on Canyon",
    "top 5 captains by MVPs",
    "top 5 winrates with at least 30 games and at most 20 games",
    "how does ranked Elo work",
    "hello Navi",
  ])
    assert(
      !autoReadsForAsk(q).some((r) => r.name === "get_statistical_ranking"),
      "No misleading automatic ranking: " + q
    );
  for (const q of [
    "CuteButEvil",
    "Cutebutevil stats",
    "stats CuteButEvil",
    "stats for CuteButEvil",
    "show me CuteButEvil's stats",
  ])
    assert(standalonePlayerCandidate(q)?.toLowerCase() === "cutebutevil", q);
  assert(
    !standalonePlayerCandidate("CuteButEvil captain winrate this season"),
    "Specific metric must not become a career overview"
  );
});

test("Navi statistical inputs reject arbitrary parameters, invalid filters and impersonation before reads", async () => {
  for (const args of [
    { metric: "discordSnowflake" },
    { metric: "wins", scope: "archive" },
    { metric: "wins", where: { playerId: "other" } },
    { metric: "wins", self: true, ign: "Other" },
    { metric: "wins", compareIgn: "Other" },
    { metric: "wins", minGames: 31, maxGames: 30 },
    { metric: "wins", minCaptainGames: -1 },
    { metric: "wins", maxGames: 5001 },
    { metric: "wins", limit: 11 },
    { metric: "elo", scope: "season" },
    { metric: "wins", scope: "current", season: 8 },
  ]) {
    let denied = false;
    try {
      await executeAiTool("get_statistical_ranking", JSON.stringify(args), {
        ...caller,
        verifyMembership: async () => {
          throw new Error("Malformed input must fail before membership/DB");
        },
      });
    } catch (e) {
      denied = e instanceof AiToolDenied;
    }
    assert(denied, JSON.stringify(args));
  }
});

test("Complete ranking evidence is exact, bounded, scoped, and safe for deterministic replies", async () => {
  const oldStats = prismaClient.playerStats.groupBy;
  const oldParts = prismaClient.gameParticipation.groupBy;
  const oldNamed = prismaClient.player.findMany;
  const oldSelf = prismaClient.player.findUnique;
  const oldSeason = prismaClient.season.findUnique;
  const oldCurrent = prismaClient.season.findFirst;
  const players = [
    { id: "own", latestIGN: "OwnPlayer" },
    { id: "tie", latestIGN: "TiePlayer" },
    { id: "rounded", latestIGN: "RoundedPlayer" },
    { id: "none", latestIGN: "NeverCaptain" },
    { id: "zero", latestIGN: "LostCaptain" },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: "leader" + i,
      latestIGN: "Leader" + i,
    })),
  ];
  const record = (playerId: string, wins: number, losses: number) => ({
    playerId,
    _sum: { wins, losses },
    _max: {
      biggestWinStreak: wins,
      biggestLosingStreak: losses,
      elo: 1000 + wins,
    },
  });
  let rows = [
    record("own", 2, 1),
    record("tie", 4, 2),
    record("rounded", 667, 333),
    record("none", 4, 0),
    record("zero", 0, 1),
    ...Array.from({ length: 12 }, (_, i) => record("leader" + i, 9, 1)),
  ];
  let counts = [
    { playerId: "own", _count: { _all: 3 } },
    { playerId: "tie", _count: { _all: 6 } },
    { playerId: "rounded", _count: { _all: 1000 } },
    { playerId: "zero", _count: { _all: 1 } },
  ];
  let statsReads = 0,
    partReads = 0;
  try {
    (prismaClient.playerStats as any).groupBy = async (a: any) => {
      statsReads++;
      assert(
        a.take === 10001 && a.by[0] === "playerId" && !!a._sum,
        "Bounded grouped population"
      );
      return rows;
    };
    (prismaClient.gameParticipation as any).groupBy = async (a: any) => {
      partReads++;
      assert(
        a.take === 10001 && a.by[0] === "playerId",
        "Bounded grouped achievements"
      );
      if (a.where.OR) {
        assert(
          a.where.OR.every(
            (v: any) => v.game.is.finished && v.team === v.game.is.winner
          ),
          "Authoritative winner and completion"
        );
        return [
          { playerId: "own", _count: { _all: 2 } },
          { playerId: "tie", _count: { _all: 4 } },
          { playerId: "rounded", _count: { _all: 667 } },
        ];
      }
      assert(
        a.where.game.is.finished === true,
        "Unfinished participation excluded"
      );
      if (a.where.mvp)
        return [
          { playerId: "own", _count: { _all: 1 } },
          { playerId: "rounded", _count: { _all: 20 } },
        ];
      return counts;
    };
    (prismaClient.player as any).findUnique = async (a: any) => {
      assert(
        a.where.discordSnowflake === caller.discordUserId,
        "Verified caller only"
      );
      return players[0];
    };
    (prismaClient.player as any).findMany = async (a: any) => {
      assert(
        !a.select.discordSnowflake,
        "No Discord identity in public evidence"
      );
      return a.where.latestIGN
        ? players.filter(
            (p) =>
              p.latestIGN.toLowerCase() ===
              a.where.latestIGN.equals.toLowerCase()
          )
        : players.filter((p) => a.where.id.in.includes(p.id));
    };
    (prismaClient.season as any).findUnique = async () => ({
      id: "relaxed",
      number: 8,
      type: "RELAXED",
    });
    (prismaClient.season as any).findFirst = async () => ({
      id: "ranked",
      number: 9,
      type: "RANKED",
    });

    const captain = await run({
      metric: "captain_win_rate",
      self: true,
      compareIgn: "TiePlayer",
    });
    assert(
      captain.status === "ok" &&
        captain.population === 4 &&
        captain.entries.every(
          (r: any) => r.rank === 2 && r.tied === 2 && r.value === 66.7
        ),
      "Exact captain ties despite displayed 66.7% for a higher ratio"
    );
    assert(
      statsReads === 1 && partReads === 2,
      "Two targets use one grouped population and two match aggregations"
    );
    assert(
      captain.entries[0].numerator * captain.entries[1].denominator ===
        captain.entries[1].numerator * captain.entries[0].denominator,
      "Samples survive projection"
    );
    const bottom = await run({
      metric: "captain_win_rate",
      direction: "ascending",
      limit: 1,
    });
    assert(
      bottom.entries[0].player === "LostCaptain" &&
        bottom.entries[0].value === 0 &&
        bottom.entries[0].denominator === 1 &&
        bottom.population === 4,
      "Never-captained players excluded; real 0% eligible"
    );
    const filtered = await run({
      metric: "captain_win_rate",
      minCaptainGames: 6,
      maxGames: 1000,
    });
    assert(
      filtered.population === 2 &&
        filtered.entries[0].player === "RoundedPlayer",
      "Filters apply before ranking"
    );
    const win = await run({
      metric: "win_rate",
      self: true,
      scope: "season",
      season: 8,
    });
    assert(
      win.entries[0].rank === 15 &&
        win.entries[0].tied === 2 &&
        win.population === 17 &&
        win.seasonType === "RELAXED",
      "Full rank beyond shortlist and correct season"
    );
    const mvps = await run({ metric: "mvps", limit: 2 });
    assert(
      mvps.entries[0].value === 20 &&
        mvps.entries[1].value === 1 &&
        mvps.population === 17,
      "Zero-award players remain eligible"
    );
    const noElo = await run({ metric: "elo", scope: "season", season: 8 });
    assert(
      noElo.status === "unsupported",
      "Relaxed never receives an Elo ranking"
    );
    const eligible = await run({
      metric: "captain_games",
      ign: "NeverCaptain",
    });
    assert(
      eligible.status === "not_eligible" &&
        eligible.unranked[0].reason === "no_captain_games",
      "Missing captain denominator is not zero percent"
    );

    const trace = new NaviTrace(
      "guild",
      "mention",
      "who has the lowest captain winrate?"
    );
    const answer = await answerAiQuestion({
      question: "who has the lowest captain winrate?",
      caller,
      organiser: false,
      knowledge: [],
      trace,
      infer: async () => {
        throw new Error("Direct ranking must not infer");
      },
    });
    assert(
      answer.kind === "deterministic" &&
        answer.text.includes("LostCaptain") &&
        answer.text.includes("0%") &&
        answer.text.includes("0/1") &&
        answer.toolNames[0] === "get_statistical_ranking",
      "Useful captain answer without provider"
    );
    const logs: string[] = [];
    const log = console.info;
    try {
      console.info = (...v: unknown[]) => logs.push(v.join(" "));
      trace.log();
    } finally {
      console.info = log;
    }
    const event = JSON.parse(logs[0].slice(logs[0].indexOf("{")));
    assert(
      event.tools[0].deterministic &&
        !event.tools[0].supplied &&
        event.tools[0].evidence.entries[0].player === "LostCaptain" &&
        event.tools[0].arguments.metric === "captain_win_rate" &&
        event.tools[0].evidence.population === 4,
      "Deterministic evidence is logged without pretending it was supplied"
    );
    assert(
      !JSON.stringify(captain).includes('"id":') &&
        !JSON.stringify(captain).includes("verified-caller"),
      "No internal IDs"
    );
    const comparisonTrace = new NaviTrace(
      "dm",
      "slash",
      "compare my captain record to TiePlayer"
    );
    const beforeComparison = statsReads;
    const compared = await answerAiQuestion({
      question: "compare my captain record to TiePlayer",
      caller,
      organiser: false,
      knowledge: [],
      trace: comparisonTrace,
      infer: async (messages) => {
        const input = JSON.stringify(messages);
        assert(
          input.includes("OwnPlayer") &&
            input.includes("TiePlayer") &&
            input.includes("playerMeanPercent") &&
            input.includes("participationWeightedPercent"),
          "Comparison evidence includes both targets and both average definitions"
        );
        return {
          content:
            "Both players have the same captain win rate, with different game counts.",
          calls: [],
        };
      },
    });
    assert(
      compared.text.includes("same captain win rate") &&
        statsReads === beforeComparison + 1,
      "Model-assisted comparison uses one population read"
    );
    try {
      console.info = (...v: unknown[]) => logs.push(v.join(" "));
      comparisonTrace.log();
    } finally {
      console.info = log;
    }
    const privateEvent = JSON.parse(logs[1].slice(logs[1].indexOf("{")));
    assert(
      privateEvent.privacy === "metadata_only" &&
        privateEvent.tools[0].supplied &&
        !privateEvent.tools[0].arguments &&
        !privateEvent.tools[0].evidence &&
        !privateEvent.question &&
        !logs[1].includes("TiePlayer"),
      "DM ranking evidence is metadata only"
    );
    counts = [...counts, { playerId: "missing", _count: { _all: 1 } }];
    assert(
      (await run({ metric: "captain_win_rate" })).status ===
        "incomplete_evidence",
      "Do not silently omit an achievement without seasonal totals"
    );
    rows = [];
    assert(
      (await run({ metric: "wins" })).status === "no_games",
      "Empty population"
    );
    rows = Array.from({ length: 10001 }, (_, i) => record(String(i), 1, 1));
    const large = await run({ metric: "wins" });
    assert(
      large.status === "population_too_large" &&
        large.complete === false &&
        !large.entries,
      "Oversized population cannot masquerade as a complete result"
    );
    (prismaClient.playerStats as any).groupBy = async () => {
      throw new Error("unavailable");
    };
    const failure = await answerAiQuestion({
      question: "top 5 players by wins",
      caller,
      organiser: false,
      knowledge: [],
      infer: async () => {
        throw new Error("Failed read must not infer");
      },
    });
    assert(
      failure.kind === "read_failed",
      "Failed DB read cannot produce fabricated ranks"
    );
  } finally {
    prismaClient.playerStats.groupBy = oldStats;
    prismaClient.gameParticipation.groupBy = oldParts;
    prismaClient.player.findMany = oldNamed;
    prismaClient.player.findUnique = oldSelf;
    prismaClient.season.findUnique = oldSeason;
    prismaClient.season.findFirst = oldCurrent;
  }
});
