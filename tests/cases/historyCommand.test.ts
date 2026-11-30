import { AnniMap, gameType, SeasonType, Team } from "@prisma/client";
import { MessageFlags } from "discord.js";
import { test } from "../framework/test";
import { assert } from "../framework/assert";
import { isDeepStrictEqual } from "node:util";
import { createChatInputInteraction } from "../framework/mocks";
import HistoryCommand from "../../src/commands/HistoryCommand";
import { Channels } from "../../src/Channels";
import { prismaClient } from "../../src/database/prismaClient";
import { PrismaUtils } from "../../src/util/PrismaUtils";
import { SeasonService } from "../../src/database/SeasonService";
import {
  buildMatchHistory,
  HistoryParticipation,
} from "../../src/logic/matchHistory/MatchHistory";
import { historyPage } from "../../src/logic/matchHistory/MatchHistoryPresentation";

function assertEqual(actual: unknown, expected: unknown): void {
  assert(
    isDeepStrictEqual(actual, expected),
    `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  );
}

function part(
  gameId: string,
  day: number,
  overrides: Partial<HistoryParticipation["game"]> = {},
  participant: Partial<HistoryParticipation> = {}
): HistoryParticipation {
  return {
    gameId,
    ignUsed: "Old_Name",
    team: Team.BLUE,
    captain: false,
    mvp: false,
    ...participant,
    game: {
      endTime: new Date(Date.UTC(2026, 0, day, 19)),
      startTime: new Date(Date.UTC(2026, 0, day, 18)),
      settings: { map: AnniMap.ANDORRA1V1 },
      winner: Team.BLUE,
      type: gameType.DRAFT,
      doubleElo: false,
      eloRated: true,
      organiserNoElo: false,
      unratedReason: null,
      scenarioId: null,
      ...overrides,
    },
  };
}

test("history derives ordered participation summary and signed checkpoint changes across unrated games", () => {
  const rows = [
    part("c", 3, { winner: Team.RED }, { mvp: true }),
    part(
      "a",
      1,
      { doubleElo: true, scenarioId: "masked-draft" },
      { captain: true, mvp: true }
    ),
    part("b", 2, { eloRated: false, doubleElo: true }),
    part("d", 4),
  ];
  const history = buildMatchHistory(
    rows,
    [
      { gameId: "a", elo: 1017 },
      { gameId: "c", elo: 1005 },
      { gameId: "d", elo: 1005 },
    ],
    new Set(),
    SeasonType.RANKED
  );
  assertEqual(
    history.matches.map((m) => m.eloChange),
    [0, -12, undefined, 17]
  );
  assertEqual(
    [history.wins, history.losses, history.captains, history.mvps],
    [3, 1, 1, 2]
  );
  assertEqual(history.matches[2].rated, false);
  assertEqual(history.matches[2].doubleElo, false);
  assertEqual(history.matches[3].doubleElo, true);
  assertEqual(history.matches[3].duration, 60);
  const page = historyPage(
    { history, ign: "New_Name", own: false, season: 7 },
    3
  );
  const embed = page.embeds[0].toJSON();
  assert(embed.title?.includes("Victory - Andorra"), "Map and result");
  assert(
    embed.description?.includes("4 games · 3W / 1L · 75.0% WR"),
    "Summary"
  );
  assert(embed.description?.includes("<t:"), "Localized timestamp");
  assert(
    embed.fields?.some((f) => f.name === "Team" && f.value.includes("Blue")),
    "Other player's team"
  );
  assert(
    embed.fields?.some((f) => f.value === "👑 Captain · ⭐ MVP"),
    "Both achievements"
  );
  assert(
    embed.fields?.some((f) => f.name === "Played as"),
    "Historical IGN"
  );
  assert(
    embed.fields?.some((f) => f.value === "+17 Elo · Double Elo"),
    "Rated Double Elo"
  );
  assert(
    embed.fields?.some((f) => f.value === "The Masked Draft"),
    "Scenario label"
  );
  assertEqual(
    page.components[0].components.map((b) => b.data.disabled),
    [false, false, true, true]
  );
  const unrated = historyPage(
    { history, ign: "New_Name", own: true, season: 7 },
    2
  ).embeds[0].toJSON();
  assert(
    unrated.fields?.some((f) => f.value === "Unrated game"),
    "Unrated"
  );
  assert(
    !unrated.fields?.some(
      (f) => f.name === "Achievements" || f.value.includes("Double Elo")
    ),
    "Omit irrelevant fields"
  );
});

test("history omits ambiguous legacy Elo and broken chains while allowing later reliable checkpoints", () => {
  const history = buildMatchHistory(
    [
      part("a", 1),
      part("b", 2),
      part("c", 3),
      part("d", 4, { eloRated: null }),
      part("e", 5),
      part("f", 6),
      part("g", 6),
      part("h", 7),
      part("i", 8),
    ],
    [
      { gameId: "b", elo: 1030 },
      { gameId: "c", elo: 1040 },
      { gameId: "e", elo: 1050 },
      { gameId: "f", elo: 1060 },
      { gameId: "g", elo: 1070 },
      { gameId: "h", elo: 1080 },
      { gameId: "i", elo: 1090 },
    ],
    new Set(),
    SeasonType.RANKED
  );
  assertEqual(
    history.matches.map((m) => m.eloChange),
    [
      10,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      10,
      undefined,
      undefined,
    ]
  );
  assertEqual(history.matches[5].rated, undefined);
  const legacy = buildMatchHistory(
    [part("a", 1), part("b", 2, { organiserNoElo: true })],
    [],
    new Set(["a", "b"]),
    SeasonType.RELAXED
  );
  assert(
    legacy.matches.every((m) => m.rated === false && m.eloChange === undefined),
    "Legacy relaxed"
  );
  const unknown = buildMatchHistory(
    [part("a", 1, { winner: "UNDECIDED" as Team, startTime: new Date(0) })],
    [],
    new Set(),
    null
  );
  assertEqual(unknown.matches[0].result, "unknown");
  assertEqual(unknown.matches[0].duration, undefined);
  assertEqual(
    historyPage(
      { history: unknown, season: 1, own: true, ign: "Test" },
      0
    ).components[0].components.map((b) => b.data.disabled),
    [true, true, true, true]
  );
});

test("history command scopes snapshots, owns navigation by message and opener, and cleans up sessions", async () => {
  const originalFind = PrismaUtils.findPlayer;
  const originalActive = SeasonService.getActiveSeason;
  const originalSeason = prismaClient.season.findUnique;
  const originalTransaction = prismaClient.$transaction;
  const originalChannel = Channels.botCommands;
  const originalNow = Date.now;
  let now = 1000;
  let queryCount = 0;
  let resolved = "";
  const selected = { id: "season7", number: 7, type: SeasonType.RANKED };
  const command = new HistoryCommand();
  const message = { id: "m1", edit: async () => {}, delete: async () => {} };
  const message2 = { ...message, id: "m2" };
  function slash(
    id: string,
    msg: any,
    strings = {},
    integers = {},
    channelId = "bot"
  ) {
    const i = createChatInputInteraction(id, {
      strings,
      integers,
      channelId,
    }) as any;
    i.user.displayAvatarURL = () => undefined;
    i.client = { users: { cache: new Map() } };
    i.fetchReply = async () => msg;
    i.editReply = async (payload: any) => {
      i.replies.push({ payload });
      return msg;
    };
    return i;
  }
  function button(customId: string, userId: string, msg: any) {
    const replies: any[] = [];
    return {
      customId,
      user: { id: userId },
      message: msg,
      replies,
      reply: async (payload: any) => {
        replies.push(payload);
      },
      update: async (payload: any) => {
        replies.push(payload);
      },
      deferUpdate: async () => {
        replies.push("deferred");
      },
    };
  }
  try {
    Date.now = () => now;
    Channels.botCommands = { id: "bot" } as any;
    PrismaUtils.findPlayer = (async (input: string) => {
      resolved = input;
      return input === "missing"
        ? null
        : { id: "player-id", latestIGN: "New_Name", discordSnowflake: "owner" };
    }) as any;
    SeasonService.getActiveSeason = (async () => selected) as any;
    prismaClient.season.findUnique = (async ({ where }: any) =>
      where.number === 6
        ? { ...selected, id: "season6", number: 6 }
        : null) as any;
    prismaClient.$transaction = (async (fn: any) => {
      queryCount++;
      return fn({
        gameParticipation: {
          findMany: async (args: any) => {
            assertEqual(args.where.playerId, "player-id");
            assertEqual(
              args.where.seasonId,
              queryCount === 1 ? "season7" : "season6"
            );
            assertEqual(args.where.game.finished, true);
            return args.where.game.OR ? [] : [part("a", 1), part("b", 2)];
          },
        },
        eloHistory: {
          findMany: async () => [
            { gameId: "a", elo: 1000 },
            { gameId: "b", elo: 1001 },
          ],
        },
      });
    }) as any;
    const own = slash("owner", message);
    await command.execute(own);
    assertEqual(resolved, "owner");
    const other = slash(
      "viewer",
      message2,
      { player: "<@owner>" },
      { season: 6 }
    );
    await command.execute(other);
    assertEqual(resolved, "<@owner>");
    assertEqual(
      other.replies[0].payload.embeds[0].toJSON().footer.text,
      "Match 1 of 2 · Season 6"
    );
    const foreign = button("history_older", "owner", message2);
    assert(!command.isOwnedNavigation(foreign as any), "Foreign user");
    await command.handleButtonPress(foreign as any);
    assertEqual(foreign.replies[0].flags, MessageFlags.Ephemeral);
    const older = button("history_older", "viewer", message2);
    assert(
      command.isOwnedNavigation(older as any),
      "Opener owns other player's history"
    );
    await command.handleButtonPress(older as any);
    assertEqual(
      older.replies[0].embeds[0].toJSON().footer.text,
      "Match 2 of 2 · Season 6"
    );
    const rapid = button("history_latest", "viewer", message2);
    await command.handleButtonPress(rapid as any);
    assertEqual(rapid.replies, ["deferred"]);
    now += 500;
    const latest = button("history_latest", "viewer", message2);
    await command.handleButtonPress(latest as any);
    assertEqual(
      latest.replies[0].embeds[0].toJSON().footer.text,
      "Match 1 of 2 · Season 6"
    );
    assertEqual(queryCount, 2);
    command.removeMessageSession(message2.id);
    const stale = button("history_oldest", "viewer", message2);
    await command.handleButtonPress(stale as any);
    assertEqual(stale.replies[0].flags, MessageFlags.Ephemeral);
    assert(
      command.isOwnedNavigation(
        button("history_older", "owner", message) as any
      ),
      "Independent menu"
    );
    const missing = slash("missing", { id: "m3" });
    await command.execute(missing);
    assert(String(missing.replies[0].payload).includes("linked"), "Unlinked");
    const invalid = slash("owner", { id: "m4" }, {}, { season: 99 });
    await command.execute(invalid);
    assert(
      String(invalid.replies[0].payload).includes("not found"),
      "Nonexistent season"
    );
  } finally {
    command.removeMessageSession(message.id);
    command.removeMessageSession(message2.id);
    PrismaUtils.findPlayer = originalFind;
    SeasonService.getActiveSeason = originalActive;
    prismaClient.season.findUnique = originalSeason;
    prismaClient.$transaction = originalTransaction;
    Channels.botCommands = originalChannel;
    Date.now = originalNow;
  }
});
