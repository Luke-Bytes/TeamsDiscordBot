import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import type {
  EventGame,
  EventGameAvailability,
  EventGamePlayerSnapshot,
  EventSignup,
  EventTeamMembership,
} from "@prisma/client";
import {
  parseGameSides,
  matchFormat,
  parseGameResult,
  gameType,
  readiness,
  eligiblePlayers,
  resolveParticipants,
  competitive,
} from "../../src/logic/EventGameRules";
import { gameStatistics, gameCsv, availabilityReport } from "../../src/logic/EventGameReports";
import {
  gameAnnouncement,
  reactionUsers,
} from "../../src/logic/EventGameDiscord";
import EventGameCommand from "../../src/commands/EventGameCommand";
import { CommandHandler } from "../../src/commands/CommandHandler";
import { eventService } from "../../src/logic/EventService";
import { eventGameService } from "../../src/logic/EventGameService";
import { GameRecoveryCoordinator } from "../../src/logic/ActiveGameRecovery";
import { ConfigManager } from "../../src/ConfigManager";
import { createChatInputInteraction } from "../framework/mocks";

const teams = ["eggs", "wized", "meramii", "banting"].map((name, i) => ({
  id: "id" + i,
  name,
  deletedAt: null as Date | null,
}));
function rejects(fn: () => unknown) {
  let rejected = false;
  try {
    fn();
  } catch {
    rejected = true;
  }
  assert(rejected, "Invalid request rejected");
}
const sides = parseGameSides("red=eggs+meramii|blue=wized+banting", teams);
const player = (
  id: string,
  teamId: string,
  sideId: string
): EventGamePlayerSnapshot => ({
  signupId: id,
  discordUserId: id,
  minecraftUUID: id,
  minecraftUsername: "IGN" + id,
  teamId,
  sideId,
});
function fixture(overrides: Partial<EventGame> = {}): EventGame {
  return {
    id: "game1",
    eventId: "event",
    number: 1,
    requestId: "request",
    title: "Cup",
    type: "OFFICIAL",
    status: "COMPLETED",
    availabilityStatus: "CLOSED",
    scheduledAt: new Date(0),
    actualStartAt: null,
    actualEndAt: null,
    map: "Coastal",
    settings: "Double",
    sides,
    invitedTeams: [],
    teamIds: sides.flatMap((s) => s.teams.map((t) => t.teamId)),
    playersNeeded: null,
    sidePlayersNeeded: null,
    deliveries: [],
    availability: [],
    availabilityClosedAt: null,
    availabilityClosedBy: null,
    availabilityToken: null,
    result: {
      ...parseGameResult(sides, { outcome: "WIN", winner: "red" }),
      recordedBy: "organiser",
      recordedAt: new Date(1),
    },
    participationStatus: "UNRECORDED",
    recordedTeamIds: [],
    participants: [],
    audit: [],
    revision: 0,
    createdBy: "organiser",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}
test("event match sides support 1v1, alliances, uneven, three/four opposing sides and subsets", () => {
  for (const [input, format] of [
    ["eggs|wized", "1v1"],
    ["eggs+meramii|wized+banting", "2v2"],
    ["eggs|wized|meramii", "1v1v1"],
    ["eggs|wized|meramii|banting", "1v1v1v1"],
    ["eggs+meramii+banting|wized", "3v1"],
    ["eggs+wized|meramii", "2v1"],
  ])
    assertEqual(
      matchFormat(parseGameSides(input, teams)),
      format,
      "Derived side composition"
    );
  assertEqual(sides[0].teams[0].teamId, "id0", "Stable team ID");
  assertEqual(sides[0].colour, "RED", "Explicit colour");
  assertEqual(
    parseGameSides("EGGS|id1", teams)[0].teams[0].name,
    "eggs",
    "Case insensitive name and exact IDs"
  );
  assertEqual(
    parseGameSides("eggs+wized|meramii", teams)[0].teams[1].teamId,
    "id1",
    "Different alliance allowed"
  );
  const renamed = teams.map((t) =>
    t.id === "id0" ? { ...t, name: "new+name|=x" } : t
  );
  assertEqual(
    parseGameSides("id0|id1", renamed)[0].teams[0].name,
    "new+name|=x",
    "Delimiter name resolved by ID"
  );
  assertEqual(
    sides[0].teams[0].name,
    "eggs",
    "Original name snapshot retained"
  );
  assertEqual(
    matchFormat(parseGameSides("eggs|wized+meramii+banting", teams)),
    "3v1",
    "Uneven format independent of side order"
  );
  rejects(() =>
    parseGameSides("eggs+meramii|wized", [
      ...teams,
      { id: "compound", name: "eggs+meramii", deletedAt: null },
    ])
  );
});
test("event match sides reject duplicate, deleted, unknown, cross-event, malformed and ambiguous sides", () => {
  for (const input of [
    "eggs",
    "eggs|",
    "eggs+|wized",
    "eggs||wized",
    "eggs|wized|meramii|banting|other",
    "eggs|eggs",
    "eggs+eggs|wized",
    "red=eggs|RED=wized",
    "purple=eggs|wized",
    "=eggs|wized",
    "red=eggs=meramii|wized",
    "eggs|other",
    "eggs|id99",
  ])
    rejects(() => parseGameSides(input, teams));
  rejects(() =>
    parseGameSides(
      "eggs|wized",
      teams.map((t) =>
        t.name === "eggs" ? { ...t, deletedAt: new Date() } : t
      )
    )
  );
  rejects(() =>
    parseGameSides("eggs|wized", [
      ...teams,
      { id: "different", name: "EGGS", deletedAt: null },
    ])
  );
  assertEqual(gameType("PRACTICE"), "PRACTICE", "Practice");
  assertEqual(gameType("OFFICIAL"), "OFFICIAL", "Official");
  rejects(() => gameType(""));
  rejects(() => gameType("RANKED"));
});
test("event match results preserve known placements, tied ranks, forfeits and non-competitive outcomes", () => {
  const four = parseGameSides(
    "red=eggs|blue=wized|green=meramii|yellow=banting",
    teams
  );
  const win = parseGameResult(four, { outcome: "WIN", winner: "green" });
  assertEqual(win.winnerSideId, "C", "Winner by colour");
  assertEqual(win.placements.length, 0, "Unknown places not fabricated");
  const full = parseGameResult(four, {
    outcome: "WIN",
    placements: "green|red|yellow|blue",
  });
  assertEqual(full.winnerSideId, "C", "Winner inferred from first");
  assertEqual(full.placements[3].rank, 4, "Full placements");
  const partial = parseGameResult(four, {
    outcome: "WIN",
    winner: "green",
    placements: "3=red|4=blue",
  });
  assertEqual(partial.placements[0].rank, 3, "Explicit sparse rank preserved");
  rejects(() =>
    parseGameResult(four, {
      outcome: "WIN",
      winner: "green",
      placements: "3=green",
    })
  );
  rejects(() =>
    parseGameResult(four, { outcome: "DRAW", placements: "1=green+red|2=blue" })
  );
  const tie = parseGameResult(four, {
    outcome: "DRAW",
    placements: "blue+red|yellow",
  });
  assertEqual(tie.placements[0].rank, 1, "First tied rank");
  assertEqual(tie.placements[2].rank, 3, "Competition ranking");
  assertEqual(
    parseGameResult(sides, { outcome: "FORFEIT", winner: "A", forfeits: "B" })
      .forfeitingSideIds[0],
    "B",
    "Forfeit recorded"
  );
  for (const outcome of ["VOID", "CANCELLED", "ABANDONED"] as const)
    assertEqual(
      parseGameResult(sides, { outcome }).winnerSideId,
      null,
      "Noncompetitive outcome"
    );
  for (const input of [
    { outcome: "WIN" },
    { outcome: "WIN", winner: "A", placements: "B|A" },
    { outcome: "WIN", placements: "A+A" },
    { outcome: "DRAW", winner: "A" },
    { outcome: "DRAW", placements: "A|B" },
    { outcome: "FORFEIT", winner: "A", forfeits: "A" },
    { outcome: "FORFEIT", winner: "A" },
    { outcome: "VOID", winner: "A" },
    { outcome: "WIN", winner: "eggs" },
    { outcome: "WIN", placements: "A|" },
  ] as any[])
    rejects(() => parseGameResult(sides, input));
});
test("side availability aggregates deduplicated players and distinguishes unknown readiness", () => {
  const a = player("a", "id0", "A"),
    b = player("b", "id2", "A"),
    c = player("c", "id2", "A");
  const rows: EventGameAvailability[] = [
    { teamId: "id0", verified: true, eligible: [a], available: [a] },
    { teamId: "id2", verified: false, eligible: [b, c], available: [] },
  ];
  assertEqual(
    readiness({ playersNeeded: 1, sidePlayersNeeded: null }, rows).readiness,
    "UNKNOWN",
    "Unverified team target"
  );
  assertEqual(
    readiness({ playersNeeded: null, sidePlayersNeeded: 1 }, rows).readiness,
    "READY",
    "Verified lower bound is sufficient"
  );
  assertEqual(
    readiness({ playersNeeded: null, sidePlayersNeeded: 2 }, rows).readiness,
    "UNKNOWN",
    "Side target cannot be decided"
  );
  assertEqual(
    readiness({ playersNeeded: null, sidePlayersNeeded: 4 }, rows).readiness,
    "NOT READY",
    "Even upper bound insufficient"
  );
  assertEqual(
    readiness({ playersNeeded: 1, sidePlayersNeeded: 1 }, rows).readiness,
    "UNKNOWN",
    "Both requirements must pass"
  );
  const verified = [
    rows[0],
    { ...rows[1], verified: true, available: [a, b, c] },
  ];
  assertEqual(
    readiness({ playersNeeded: 1, sidePlayersNeeded: 3 }, verified).available,
    3,
    "Side totals deduplicate identity"
  );
  assertEqual(
    readiness({ playersNeeded: null, sidePlayersNeeded: null }, verified)
      .readiness,
    null,
    "No targets no readiness"
  );
});
test("actual event participation is independent of reactions and permits explicit eligible substitutes", () => {
  const roster = [
    {
      id: "a",
      discordUserId: "100000000000000001",
      minecraftUUID: "uuid-a",
      minecraftUsername: "Alpha",
      status: "CONFIRMED",
    },
    {
      id: "b",
      discordUserId: "100000000000000002",
      minecraftUUID: "uuid-b",
      minecraftUsername: "Beta",
      status: "CONFIRMED",
    },
    { id: "c", minecraftUsername: "Charlie", status: "CONFIRMED" },
    { id: "d", minecraftUsername: "Delta", status: "RESERVE" },
  ] as EventSignup[];
  const memberships = [
    { signupId: "a", teamId: "id0", kind: "PLAYER" },
    { signupId: "b", teamId: "id1", kind: "PLAYER" },
    { signupId: "c", teamId: "id0", kind: "NON_PLAYING_CAPTAIN" },
  ] as EventTeamMembership[];
  const eligible = eligiblePlayers(sides, roster, memberships);
  assertEqual(eligible.length, 2, "Non-playing captain and reserve excluded");
  const played = resolveParticipants(
    "Alpha <@100000000000000002>",
    roster,
    memberships,
    "id0",
    "A",
    true
  );
  assertEqual(
    played.length,
    2,
    "Replacement explicitly accepted without reactions"
  );
  assertEqual(played[1].teamId, "id0", "Actual team snapshot");
  assertEqual(memberships[1].teamId, "id1", "Permanent roster not changed");
  roster[0].minecraftUsername = "Renamed";
  assertEqual(
    played[0].minecraftUsername,
    "Alpha",
    "Historical IGN snapshot immutable"
  );
  for (const input of [
    "Beta",
    "Charlie",
    "Delta",
    "Renamed Renamed",
    "missing",
  ])
    rejects(() =>
      resolveParticipants(input, roster, memberships, "id0", "A", false)
    );
  assertEqual(
    resolveParticipants("none", roster, memberships, "id0", "A", false).length,
    0,
    "Explicitly empty team"
  );
});
test("event statistics count unique matches, allied team appearances, known outcomes and actual participation only", () => {
  const a = player("a", "id0", "A"),
    b = player("b", "id2", "A"),
    p = player("p", "id1", "B");
  const g = fixture({
    availability: [
      { teamId: "id0", verified: true, eligible: [a, b], available: [a, b] },
    ],
    participants: [p],
    participationStatus: "PARTIAL",
  });
  const complete = fixture({
    id: "game2",
    number: 2,
    type: "PRACTICE",
    participationStatus: "COMPLETE",
    participants: [p],
    actualStartAt: new Date(0),
    actualEndAt: new Date(120000),
  });
  const voided = fixture({
    id: "void",
    result: {
      ...parseGameResult(sides, { outcome: "VOID" }),
      recordedBy: "x",
      recordedAt: new Date(),
    },
  });
  const games = [
    g,
    complete,
    voided,
    fixture({ status: "CANCELLED" }),
    fixture({ status: "ABANDONED" }),
  ];
  const stats = gameStatistics(games);
  assertEqual(stats.matches, 2, "Only unique competitive matches");
  assertEqual(
    stats.teams.reduce((sum, t) => sum + t.appearances, 0),
    8,
    "Four team appearances per allied match"
  );
  assertEqual(
    stats.teams.find((t) => t.id === "id0")?.wins,
    2,
    "First winning ally"
  );
  assertEqual(
    stats.teams.find((t) => t.id === "id2")?.wins,
    2,
    "Second winning ally"
  );
  assertEqual(
    stats.teams.find((t) => t.id === "id0")?.knownPlacements,
    0,
    "No fabricated placements"
  );
  assertEqual(
    stats.players.length,
    1,
    "No player stats from reactions or partial participation"
  );
  assertEqual(stats.players[0].appearances, 1, "Actual participation only");
  assertEqual(stats.totalMinutes, 2, "Known duration only");
  assertEqual(
    gameStatistics(games.filter((g) => g.type === "OFFICIAL")).matches,
    1,
    "Official filter"
  );
  assertEqual(
    gameStatistics(games.filter((g) => g.type === "PRACTICE")).matches,
    1,
    "Practice filter"
  );
  assert(!competitive(voided), "Voided match excluded");
  const exported = gameCsv([g, complete]);
  assertEqual(
    exported["matches.csv"].trim().split("\r\n").length,
    3,
    "One match row per game"
  );
  assertEqual(
    exported["sides-teams.csv"].trim().split("\r\n").length,
    9,
    "Separate team appearance rows"
  );
  assert(
    exported["availability.csv"].includes("IGNa") &&
      !exported["participants.csv"].includes("IGNa"),
    "Reaction and actual attendance datasets independent"
  );
  assert(
    gameCsv([fixture({ title: "=formula" })])["matches.csv"].includes(
      "'=formula"
    ),
    "Spreadsheet formula neutralised"
  );
});
test("event game command and announcement presentation include required classification and alliance instructions", () => {
  const json = new EventGameCommand().data.toJSON();
  const announce = json.options?.find((o) => o.name === "announce") as any;
  assert(
    announce.options.find((o: any) => o.name === "type").required,
    "Required classification"
  );
  assert(
    !announce.options.find((o: any) => o.name === "sides").required &&
      !announce.options.find((o: any) => o.name === "title").required,
    "Sides and title optional"
  );
  const g = fixture({
    type: "PRACTICE",
    availabilityStatus: "OPEN",
    status: "SCHEDULED",
  });
  const delivery = {
    teamId: "id0",
    channelId: "channel",
    roleId: "role",
    status: "READY" as const,
    messageId: "message",
    attemptId: null,
    attemptedAt: null,
  };
  const embed = gameAnnouncement(g, delivery).toJSON();
  assert(embed.title?.includes("PRACTICE"), "Classification in embed");
  assert(
    embed.description?.includes("YOUR SIDE") &&
      embed.description?.includes("Allies:** meramii") &&
      embed.description?.includes("✅"),
    "Alliance and checkmark instructions"
  );
  const invitedTeams = sides.flatMap((s) => s.teams);
  const pending = fixture({ title: "", sides: [], teamIds: [], invitedTeams, status: "SCHEDULED", availabilityStatus: "OPEN", result: null });
  const invitation = gameAnnouncement(pending, delivery).toJSON();
  assertEqual(invitation.title, "OFFICIAL • Game #1", "No empty title separator");
  assert(invitation.description?.includes("To be decided") && invitation.description?.includes("✅"), "Availability-first invite");
  const p = player("invite", "id0", "");
  const rows = [{ teamId: "id0", verified: true, eligible: [p], available: [p] }];
  assert(availabilityReport(pending, rows).includes("eggs: 1/1"), "Invited team report");
  const selected = fixture({ invitedTeams, sides: parseGameSides("wized|banting", teams), teamIds: ["id1", "id3"], availability: rows });
  assert(gameAnnouncement(selected, delivery).toJSON().description?.includes("not currently selected"), "Excluded team receives clear update");
  assert(availabilityReport(selected, rows).includes("eggs (not selected): 1/1"), "Unselected team availability retained");
  assert(gameCsv([selected])["availability.csv"].includes("IGNinvite"), "Unselected availability exported");
});
test("event-game routes organiser commands and autocomplete independently of Friendly War recovery", async () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  const event = { id: "cup", guildId: "guild", title: "Winter Cup", state: "OPEN" } as any;
  const originalGet = eventService.get;
  const originalList = eventService.list;
  const originalGames = eventGameService.list;
  const originalEnter = GameRecoveryCoordinator.enterOperation;
  let gameReads = 0, eventReads = 0, recoveryCalls = 0;
  const member = { roles: { cache: new Set([ConfigManager.getConfig().roles.organiserRole]) } };
  const guild = { id: "guild", members: { cache: new Map([["organiser", member]]) } };
  const make = (user: string, autocomplete = false, legacy = false) => {
    const i = createChatInputInteraction(user, { subcommand: "history", commandName: legacy ? "event" : "event-game", strings: { event: "cup" } }) as any;
    i.user.tag = user;
    Object.assign(i, {
      guild, guildId: guild.id, member: guild.members.cache.get(user), inGuild: () => true,
      isChatInputCommand: () => !autocomplete, isAutocomplete: () => autocomplete,
      isButton: () => false, isStringSelectMenu: () => false, isUserSelectMenu: () => false,
      isModalSubmit: () => false, isMessageContextMenuCommand: () => false,
      respond: async (choices: unknown) => i.replies.push({ type: "autocomplete", payload: choices }),
    });
    i.options.getSubcommandGroup = () => legacy ? "game" : null;
    i.options.getFocused = () => ({ name: "event", value: "winter" });
    return i;
  };
  try {
    GameRecoveryCoordinator.enterOperation = () => { recoveryCalls++; return null; };
    eventService.get = async (guildId, id) => {
      assertEqual(guildId, guild.id, "Guild-scoped event");
      assertEqual(id, event.id, "Explicit event selection");
      return event;
    };
    eventService.list = async () => { eventReads++; return [event]; };
    eventGameService.list = async (guildId, eventId) => {
      assertEqual(guildId, guild.id, "Guild-scoped games");
      assertEqual(eventId, event.id, "Event-scoped games");
      gameReads++;
      return [];
    };
    const authorised = make("organiser");
    await handler.handleInteraction(authorised);
    assert(authorised.replies.some((r: any) => r.payload?.content === "No matching event games."), "New command executes match history");
    const legacy = make("organiser", false, true);
    await handler.handleInteraction(legacy);
    assert(legacy.replies.some((r: any) => r.payload?.content === "No matching event games."), "Stale command still executes safely");
    const denied = make("player");
    await handler.handleInteraction(denied);
    assert(denied.replies.some((r: any) => r.payload?.content?.includes("do not have permission")), "Non-organisers denied");
    assertEqual(gameReads, 2, "Only authorised requests read games");
    const autocomplete = make("organiser", true);
    await handler.handleInteraction(autocomplete);
    assertEqual(autocomplete.replies[0].payload[0].value, "cup", "Event autocomplete works");
    const deniedAutocomplete = make("player", true);
    await handler.handleInteraction(deniedAutocomplete);
    assertEqual(deniedAutocomplete.replies[0].payload.length, 0, "Unauthorised autocomplete returns no events");
    assertEqual(eventReads, 1, "No unauthorised event listing");
    assertEqual(recoveryCalls, 0, "Event operations do not enter ordinary game recovery");
  } finally {
    eventService.get = originalGet;
    eventService.list = originalList;
    eventGameService.list = originalGames;
    GameRecoveryCoordinator.enterOperation = originalEnter;
  }
});

test("reaction retrieval paginates, excludes bots, and reports fetch failures as unknown", async () => {
  const g = fixture({ availabilityStatus: "OPEN" }),
    d = {
      teamId: "id0",
      channelId: "channel",
      roleId: "role",
      status: "READY" as const,
      messageId: "message",
      attemptId: null,
      attemptedAt: null,
    };
  let count = 0;
  const users = Array.from({ length: 100 }, (_, i) => ({
    id: String(i),
    bot: i === 0,
  }));
  const batch = (rows: any[]) => ({
    size: rows.length,
    values: () => rows.values(),
    last: () => rows[rows.length - 1],
  });
  const reaction = {
    emoji: { name: "✅", id: null },
    users: {
      fetch: async (o: any) => {
        count++;
        if (count === 1) return batch(users);
        assertEqual(o.after, "99", "Pagination cursor");
        return batch([{ id: "100", bot: false }]);
      },
    },
  };
  const message = {
    author: { id: "bot" },
    embeds: [{ footer: { text: "EVENT_GAME:v1:game1:id0" } }],
    reactions: { cache: { find: () => reaction } },
  };
  const guild = {
    client: { user: { id: "bot" } },
    channels: {
      fetch: async () => ({
        isTextBased: () => true,
        isThread: () => false,
        messages: { fetch: async () => message },
      }),
    },
  } as any;
  const result = await reactionUsers(guild, g, d);
  assertEqual(result?.size, 100, "All non-bot reaction users across pages");
  guild.channels.fetch = async () => {
    throw new Error("Discord unavailable");
  };
  assertEqual(
    await reactionUsers(guild, g, d),
    null,
    "Unknown on retrieval failure"
  );
});
