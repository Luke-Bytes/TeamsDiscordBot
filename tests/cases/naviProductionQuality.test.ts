import { test } from "../framework/test";
import { reviewedKnowledge } from "../framework/knowledgeFixture";
import { assert } from "../framework/assert";
import {
  autoReadsForAsk,
  standalonePlayerCandidate,
} from "../../src/ai/AiAutoReads";
import { resolveAiPlayerReferences } from "../../src/ai/AiPlayerReferences";
import { NaviTrace, safeNaviLogText } from "../../src/ai/NaviTrace";
import { executeAiTool } from "../../src/ai/AiTools";
import { prismaClient } from "../../src/database/prismaClient";
import { retrieveApprovedKnowledge } from "../../src/ai/Knowledge";

test("Production Navi intents select the right scope without interpreting ordinary chat as stats", async () => {
  for (const name of [
    "SmallSpoon",
    "backmobe",
    "alyX0x",
    "JOJOB3AN",
    "wized",
    "AgentPanda_",
    "Deshigh",
    "The_Yoyodude",
    "SunNika",
    "xNolva",
  ])
    assert(
      standalonePlayerCandidate(name) === name,
      "Standalone player candidate: " + name
    );
  for (const word of ["hello", "meow", "Scout", "Coastal", "nexus", "help"])
    assert(
      !standalonePlayerCandidate(word),
      "Ordinary one-word chat is not a stats probe"
    );
  for (const [question, tool] of [
    ["how many MVP does SmallSpoon have", "get_player_all_time_stats"],
    [
      "what was the biggest losing streak for xNolva",
      "get_player_all_time_stats",
    ],
    [
      "where am i on the leaderboard considering winrate",
      "get_my_win_rate_rank",
    ],
    [
      "where am i on the leaderboard considering win rate in season 8",
      "get_my_win_rate_rank",
    ],
  ])
    assert(autoReadsForAsk(question)[0]?.name === tool, question);
  assert(
    autoReadsForAsk("Give me a controversial take").length === 0,
    "Banter needs no stats read"
  );
  assert(
    JSON.parse(
      autoReadsForAsk("where am i on the career leaderboard by win rate")[0]
        .arguments
    ).scope === "career",
    "Do not substitute a seasonal rank for career"
  );
  const references = await resolveAiPlayerReferences(
    "is <@222222222222222222> good player?",
    "111111111111111111",
    { status: "linked", ign: "Caller" },
    async () => ({ status: "linked", ign: "SmallSpoon" })
  );
  assert(
    references.question === "is SmallSpoon good player?",
    "Natural mention resolution"
  );
  assert(
    autoReadsForAsk(references.question).some(
      (read) => read.name === "get_player_all_time_stats"
    ),
    "Assessment uses career evidence"
  );
  const docs = retrieveApprovedKnowledge(
    reviewedKnowledge(),
    "how do i end the announcement poll for maps",
    true
  );
  assert(
    docs.some(
      (doc) =>
        doc.heading === "Map choice and voting" &&
        doc.content.includes("10 minutes") &&
        doc.content.includes("no supported slash command")
    ),
    "Map poll instructions are retrieved"
  );
});

test("Navi trace is bounded, distinguishes supplied evidence and protects private requests", () => {
  const logs: string[] = [];
  const original = console.info;
  console.info = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    const trace = new NaviTrace(
      "guild",
      "mention",
      "SmallSpoon\n\u001b[31m <@222222222222222222>"
    );
    trace.provider = "groq";
    trace.model = "test-model";
    trace.retrieved = ["docs/ai/example.md (stats, lines 1-3, sha256:test)"];
    const read = trace.beginTool(
      "get_player_all_time_stats",
      "automatic",
      true
    );
    trace.validated(read, { ign: "SmallSpoon", arbitrary: "private argument" });
    const payload = {
      status: "ok",
      wins: 11,
      losses: 7,
      mvps: 4,
      secret: "private payload",
    };
    trace.observed(read, payload, JSON.stringify(payload));
    read.queued = true;
    trace.inference();
    const denied = trace.beginTool("gsk_untrusted_tool_name", "model", false);
    denied.status = "denied";
    const large = trace.beginTool("get_player_stats", "model", true);
    trace.observed(large, { status: "ok" }, '{"status":"result_too_large"}');
    trace.reply = "FW stats " + "a".repeat(5000);
    trace.outcome = "completed";
    trace.delivery = "failed";
    trace.log();
    const event = JSON.parse(logs[0].slice(logs[0].indexOf("{")));
    assert(
      event.request_id &&
        event.delivery === "failed" &&
        event.question.includes("SmallSpoon"),
      "Correlation and delivery state"
    );
    assert(
      event.tools[0].supplied &&
        event.tools[0].evidence.mvps === 4 &&
        event.tools[0].arguments.ign === "SmallSpoon",
      "Allowlisted evidence"
    );
    assert(
      event.tools[1].status === "denied" &&
        !event.tools[1].supplied &&
        event.tools[2].status === "ok" &&
        event.tools[2].observation_status === "result_too_large" &&
        event.tools[2].partial,
      "Tool attempt, denial and truncation are distinct"
    );
    // eslint-disable-next-line no-control-regex -- Verify logs contain no ANSI escape characters.
    const unsafeLogCharacters = /[\r\n\u001b]/;
    assert(
      event.reply.length <= 1900 &&
        !unsafeLogCharacters.test(logs[0]) &&
        !/private (argument|payload)|222222222222222222|gsk_untrusted/.test(
          logs[0]
        ),
      "Bounded, safe, no raw payloads"
    );
    for (const scope of ["dm", "guild"] as const) {
      const privateTrace = new NaviTrace(
        scope,
        "slash",
        "a confidential message"
      );
      privateTrace.protect();
      privateTrace.reply = "confidential answer";
      privateTrace.log();
    }
    assert(
      logs
        .slice(1)
        .every(
          (line) =>
            !line.includes("confidential") && line.includes("metadata_only")
        ),
      "Private text excluded"
    );
    for (const value of [
      "mongodb+srv://user:password@cluster/db",
      "Bearer a-secret",
      "gsk_abcdefghijklmnopqrstuv",
      "BOT_TOKEN=abc",
    ])
      assert(
        !safeNaviLogText(value, 100).includes(value),
        "Credential redaction"
      );
  } finally {
    console.info = original;
  }
});

test("Win-rate position uses exact ratios, excludes zero games, distinguishes missing rows and never accepts another user", async () => {
  const oldPlayer = prismaClient.player.findUnique;
  const oldSeason = prismaClient.season.findUnique;
  const oldRows = prismaClient.playerStats.findMany;
  let rows = [
    { playerId: "own", wins: 2, losses: 1 },
    { playerId: "better", wins: 3, losses: 1 },
    { playerId: "tie", wins: 4, losses: 2 },
    { playerId: "worse", wins: 1, losses: 1 },
    { playerId: "zero", wins: 0, losses: 0 },
  ];
  let reads = 0;
  try {
    (prismaClient.player as any).findUnique = async (args: any) => {
      assert(args.where.discordSnowflake === "caller", "Self is server-bound");
      return { id: "own" };
    };
    (prismaClient.season as any).findUnique = async () => ({
      id: "season",
      number: 8,
      type: "RELAXED",
    });
    (prismaClient.playerStats as any).findMany = async (args: any) => {
      reads++;
      assert(
        args.where.seasonId === "season" &&
          args.take === 10001 &&
          !args.select.elo,
        "Season-scoped bounded projection, not Elo"
      );
      return rows;
    };
    const caller = {
      guildId: "guild",
      discordUserId: "caller",
      verifyMembership: async () => ({ member: true, organiser: false }),
    };
    const rank = async () =>
      (await executeAiTool(
        "get_my_win_rate_rank",
        '{"season":8}',
        caller
      )) as any;
    const result = await rank();
    assert(
      result.rank === 2 &&
        result.population === 4 &&
        result.winRatePercent === 66.7 &&
        result.type === "RELAXED" &&
        reads === 1,
      "Rank exact despite ties and rounding"
    );
    rows = [{ playerId: "own", wins: 0, losses: 0 }];
    assert((await rank()).status === "no_games", "Zero games");
    rows = [];
    assert((await rank()).status === "no_stats", "Missing is not zero");
    rows = Array.from({ length: 10001 }, (_, i) => ({
      playerId: String(i),
      wins: 1,
      losses: 1,
    }));
    assert(
      (await rank()).status === "population_too_large",
      "Never rank an incomplete population"
    );
  } finally {
    prismaClient.player.findUnique = oldPlayer;
    prismaClient.season.findUnique = oldSeason;
    prismaClient.playerStats.findMany = oldRows;
  }
});
