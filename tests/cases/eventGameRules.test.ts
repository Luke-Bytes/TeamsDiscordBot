import { test } from "../framework/test";
import {
  effectiveRoster,
  guestRoster,
  participantTeams,
  rosterAvailability,
  rosterLocked,
} from "../../src/logic/EventGameRosterState";
import {
  reminderDue,
  reminderClaimed,
  attendanceReminderPayload,
} from "../../src/logic/EventGameReminders";
import { lockedRosterReport } from "../../src/logic/EventGameRosterReport";
import { eventGameLockEmbeds } from "../../src/logic/EventGameLockPresentation";
import { presentationColour } from "../../src/util/DiscordPresentation";
import {
  ChannelType,
  Collection,
  PermissionFlagsBits as P,
  type Guild,
} from "discord.js";
import {
  eventMissing,
  manualAttendanceMessages,
  resolveAttendanceContext,
  teamAttendance,
  type attendanceResources,
} from "../../src/logic/EventGameAttendance";
import type { EventDatabase } from "../../src/logic/EventTransaction";
import { createEventDiscordFixture } from "../framework/eventTeamDiscordFixture";
import { syncEventGameRooms } from "../../src/logic/EventGameRooms";
import { gameRooms, roomOverwrites } from "../../src/logic/EventGameRoomState";
import { loadGuildResources } from "../../src/logic/EventTeamDiscordResources";
import { ownedIds, validRole } from "../../src/logic/EventTeamDiscordPreflight";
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
import {
  gameStatistics,
  gameCsv,
  availabilityReport,
  registeredGameReport,
  gameSummary,
  gameHistorySummary,
  gameView,
} from "../../src/logic/EventGameReports";
import {
  gameAnnouncement,
  reactionUsers,
} from "../../src/logic/EventGameDiscord";
import { eventGameAnnouncementSummary } from "../../src/logic/EventGameAnnouncementSummary";
import EventGameCommand from "../../src/commands/EventGameCommand";
import { executeEventGame } from "../../src/commands/EventGameCommands";
import {
  sideSelectionInput,
  sideTeamChoices,
} from "../../src/commands/EventGameSideOptions";
import { sideRosterPayload } from "../../src/logic/EventGameRoomRoster";
import { resolveRosterGame } from "../../src/logic/EventGameRoster";
import {
  gameNumberChoices,
  swapPlayerChoices,
  swapPlayerInput,
} from "../../src/commands/EventGameRosterOptions";
import { respondToGameReport } from "../../src/commands/EventCommandSupport";
import {
  parseAnnouncementTime,
  announcementClassChoices,
  announcementMapChoices,
  parseAnnouncementClasses,
} from "../../src/util/AnnouncementOptions";
import { CommandHandler } from "../../src/commands/CommandHandler";
import { eventService } from "../../src/logic/EventService";
import {
  EventGameService,
  eventGameService,
} from "../../src/logic/EventGameService";
import { GameRecoveryCoordinator } from "../../src/logic/ActiveGameRecovery";
import { ConfigManager } from "../../src/ConfigManager";
import { createChatInputInteraction } from "../framework/mocks";

import { EventGameManagementPanel } from "../../src/commands/EventGameManagementPanel";
import {
  gameActions,
  pageChoices,
} from "../../src/commands/EventGameManagementViews";
import {
  chooseGameSelection,
  selectionState,
  saveGameSelection,
} from "../../src/commands/EventGamePanelSelections";
import {
  claimEventVoiceMove,
  requireEventVoiceClaim,
  withEventVoiceMutation,
} from "../../src/logic/EventVoiceMoveClaim";
import type {
  ChatInputCommandInteraction,
  ButtonInteraction,
  StringSelectMenuInteraction,
  InteractionEditReplyOptions,
  GuildMember,
} from "discord.js";
import type { StandaloneEvent } from "@prisma/client";

test("match management binds confirmations to owner, original match and revision", async () => {
  const eventId = "012345678901234567890123";
  let current = fixture({
    id: "112345678901234567890123",
    eventId,
    status: "SCHEDULED",
    result: null,
    audit: [savedRosterAudit("LOCK_ROSTER", "organiser")],
  });
  const original = {
    get: eventService.get,
    gameGet: eventGameService.get,
    start: eventGameService.start,
  };
  let allowed = true,
    writes = 0;
  const member = {
    roles: { cache: new Set([ConfigManager.getConfig().roles.organiserRole]) },
  } as unknown as GuildMember;
  const guild = {
    id: "guild",
    members: {
      fetch: async () => (allowed ? member : { roles: { cache: new Set() } }),
    },
  } as unknown as Guild;
  const panel = new EventGameManagementPanel();
  let payload: InteractionEditReplyOptions | undefined;
  let error = "";
  const editReply = async (p: InteractionEditReplyOptions) => {
    payload = p;
  };
  const base = {
    guild,
    guildId: guild.id,
    channelId: "channel",
    user: { id: "organiser" },
    member,
    editReply,
  };
  function id(action: string) {
    const rows = payload?.components as readonly {
      toJSON(): { components: { custom_id?: string }[] };
    }[];
    const component = rows
      .flatMap((row) => row.toJSON().components)
      .find((c) => c.custom_id?.startsWith("ux:eg:" + action + ":"));
    assert(component?.custom_id, "Expected " + action + " control");
    return component!.custom_id!;
  }
  async function open(user = "organiser") {
    await panel.open({
      ...base,
      user: { id: user },
      options: { getString: () => eventId, getInteger: () => 1 },
    } as unknown as ChatInputCommandInteraction);
  }
  async function control(customId: string, value?: string, user = "organiser") {
    error = "";
    const i = {
      ...base,
      user: { id: user },
      customId,
      values: value ? [value] : [],
      isButton: () => value === undefined,
      isStringSelectMenu: () => value !== undefined,
      isModalSubmit: () => false,
      deferUpdate: async () => {},
      reply: async (p: { content: string }) => {
        error = p.content;
      },
      followUp: async (p: { content: string }) => {
        error = p.content;
      },
    };
    await panel.handle(
      i as unknown as ButtonInteraction | StringSelectMenuInteraction
    );
  }
  try {
    eventService.get = async () =>
      ({ id: eventId, state: "OPEN", title: "Cup" }) as StandaloneEvent;
    eventGameService.get = async (guildId, event, number) => {
      assertEqual(guildId, guild.id, "Guild bound");
      assertEqual(event, eventId, "Event bound");
      assertEqual(number, 1, "Original match bound");
      return current;
    };
    eventGameService.start = async (
      _guild,
      event,
      number,
      _actor,
      _at,
      revision
    ) => {
      assertEqual(event, eventId, "Saved event");
      assertEqual(number, 1, "Saved match");
      assertEqual(revision, current.revision, "Revision at write");
      writes++;
      current = {
        ...current,
        status: "IN_PROGRESS",
        revision: current.revision + 1,
      };
      return current;
    };
    await open();
    await control(id("select"), "start");
    const first = id("confirm");
    await control(first, undefined, "another");
    assert(error.includes("another organiser"), "Foreign owner refused");
    await open("second");
    await control(id("select"), "start", "second");
    const second = id("confirm");
    await control(first);
    assertEqual(writes, 1, "Confirmed once");
    await control(first);
    assert(error.length > 0, "Replay rejected");
    await control(second, undefined, "second");
    assert(error.length > 0, "Competing stale revision rejected");
    assertEqual(writes, 1, "No duplicate mutation");
    current = { ...current, status: "SCHEDULED" };
    await open();
    await control(id("select"), "start");
    allowed = false;
    await control(id("confirm"));
    assert(error.includes("no longer have permission"), "Fresh role check");
    assertEqual(writes, 1, "Role loss blocks writes");
  } finally {
    eventService.get = original.get;
    eventGameService.get = original.gameGet;
    eventGameService.start = original.start;
  }
});

test("match selections page all candidates and append two without replacement", async () => {
  const game = fixture({ status: "SCHEDULED", result: null });
  const players = Array.from({ length: 53 }, (_, index) =>
    player(String(index), teams[0].id, sides[0].id)
  );
  const initial = selectionState(
    { eventId: game.eventId, game },
    { mode: "add", players, selected: [] }
  );
  assert(initial.kind === "select", "Selection opened");
  if (initial.kind !== "select") return;
  const pages = [0, 1, 2].flatMap(
    (index) => pageChoices(initial.choices, index).items
  );
  assertEqual(
    new Set(pages.map((p) => p.value)).size,
    53,
    "Every player remains selectable"
  );
  const first = await chooseGameSelection({} as Guild, initial, "0");
  if (first.kind !== "select") throw new Error("Expected selection");
  const second = await chooseGameSelection({} as Guild, first, "52");
  if (second.kind !== "select") throw new Error("Expected selection");
  const confirmed = saveGameSelection(second);
  assert(
    confirmed.kind === "confirm" && confirmed.mutation.action === "add",
    "Append operation selected"
  );
  if (confirmed.kind === "confirm" && confirmed.mutation.action === "add")
    assertEqual(
      confirmed.mutation.players.join(","),
      "0,52",
      "Both late players retained"
    );
  assert(
    !gameActions(fixture(), false).some((c) => c.value === "start"),
    "Finished events read-only"
  );
});

test("voice and roster operation admission prevents overlapping same-event changes", async () => {
  const release = claimEventVoiceMove("guild-test", "match-event");
  try {
    let blocked = false;
    try {
      await withEventVoiceMutation("guild-test", "match-event", async () => {
        throw new Error("must not enter");
      });
    } catch (e) {
      blocked =
        e instanceof Error && e.message.includes("voice or room operation");
    }
    assert(blocked, "Same event mutation blocked before transaction");
    assertEqual(
      await withEventVoiceMutation("guild-test", "other-event", async () => 42),
      42,
      "Independent event not blocked"
    );
    rejects(() => claimEventVoiceMove("guild-test", "other-event"));
    requireEventVoiceClaim("guild-test", release);
  } finally {
    release();
  }
  await withEventVoiceMutation("guild-test", "match-event", async () => {
    rejects(() => claimEventVoiceMove("guild-test", "match-event"));
  });
  const next = claimEventVoiceMove("guild-test", "match-event");
  try {
    release();
    requireEventVoiceClaim("guild-test", next);
  } finally {
    next();
  }
});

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
function savedRosterAudit(
  action: string,
  actor: string,
  reason: string | null = null,
  previous: EventGame["audit"][number]["previous"] = null,
  next: EventGame["audit"][number]["next"] = null
): EventGame["audit"][number] {
  return { action, actor, at: new Date(0), reason, previous, next };
}
test("individual guests retain their team and receive only their selected side's access", () => {
  const selected = parseGameSides("red=eggs|blue=wized", teams);
  const a = {
    ...player("20000000000000001", teams[2].id, ""),
    minecraftUsername: "GuestOne",
  };
  const b = {
    ...player("20000000000000002", teams[2].id, ""),
    minecraftUsername: "GuestTwo",
  };
  const c = {
    ...player("20000000000000003", teams[2].id, ""),
    minecraftUsername: "GuestThree",
  };
  const game = fixture({
    sides: selected,
    teamIds: selected.flatMap((side) => side.teams.map((team) => team.teamId)),
    invitedTeams: teams.map((team) => ({ teamId: team.id, name: team.name })),
    availability: [
      {
        teamId: a.teamId,
        verified: true,
        eligible: [a, b, c],
        available: [a, b],
      },
    ],
    audit: [
      savedRosterAudit("LOCK_ROSTER", "organiser"),
      savedRosterAudit("ASSIGN_ROSTER_SIDE", "organiser", null, null, {
        player: a,
        sideId: selected[0].id,
      }),
      savedRosterAudit("ASSIGN_ROSTER_SIDE", "organiser", null, null, {
        player: b,
        sideId: selected[1].id,
      }),
    ],
  });
  assertEqual(
    guestRoster(game, selected[0].id)[0].signupId,
    a.signupId,
    "Red guest"
  );
  assertEqual(
    guestRoster(game, selected[1].id)[0].signupId,
    b.signupId,
    "Blue guest"
  );
  assertEqual(
    participantTeams(game).filter((team) => team.id === a.teamId).length,
    1,
    "Original guest team recorded once"
  );
  const grants = roomOverwrites("guild", {
    key: "red:voice",
    token: "token",
    kind: "voice",
    voiceAccess: "connect-only",
    name: "eggs",
    categoryId: "category",
    roleIds: ["role-eggs"],
    memberIds: [a.discordUserId],
    organiserId: "organiser",
    botId: "bot",
    channelId: null,
    removed: false,
  });
  assertEqual(grants[0].deny, P.Connect, "Everyone denied only Connect");
  assertEqual(
    grants.find((grant) => grant.id === a.discordUserId)?.allow,
    P.Connect,
    "Guest can connect"
  );
  assert(
    !grants.some(
      (grant) => grant.id === b.discordUserId || grant.id === "role-meramii"
    ),
    "Opposite guest and source team not granted access"
  );
  const swapped = {
    ...game,
    audit: [
      ...game.audit,
      savedRosterAudit("SWAP_ROSTER", "organiser", null, a, c),
    ],
  };
  assertEqual(
    guestRoster(swapped, selected[0].id)[0].signupId,
    c.signupId,
    "Guest replacement inherits selected side"
  );
  const returned = {
    ...game,
    audit: [
      ...game.audit,
      savedRosterAudit("ASSIGN_ROSTER_SIDE", "organiser", null, null, {
        player: a,
        sideId: "",
      }),
    ],
  };
  assertEqual(
    guestRoster(returned).length,
    1,
    "Returning to pool removes the assignment"
  );
  assertEqual(
    effectiveRoster(returned).length,
    2,
    "Returning to pool preserves the roster"
  );
});

test("lock confirmation uses structured roster fields, truthful status and bounded pages", () => {
  const a = player("1", teams[0].id, sides[0].id);
  const b = {
    ...player("2", teams[0].id, sides[0].id),
    minecraftUsername: "Other_IGN",
  };
  const rows = teams.map((team) => ({
    teamId: team.id,
    verified: true,
    eligible: team.id === a.teamId ? [a, b] : [],
    available: team.id === a.teamId ? [a] : [],
  }));
  const game = fixture({
    status: "SCHEDULED",
    result: null,
    availabilityStatus: "CLOSED",
    availability: rows,
    audit: [savedRosterAudit("LOCK_ROSTER", "actor")],
  });
  const [embed] = eventGameLockEmbeds(game, "lock").map((p) => p.toJSON());
  assertEqual(embed.title, "Rosters locked", "Specific success title");
  assertEqual(embed.color, presentationColour.success, "Success colour");
  assert(
    embed.fields?.some(
      (field) =>
        field.name === "Locked players" && field.value === "1 / 2 eligible"
    ),
    "Summary count"
  );
  const team = embed.fields?.find((field) => field.name.startsWith("eggs —"));
  assert(
    team?.value.includes("IGN1") &&
      team.value.includes("Other eligible at close"),
    "Distinct roster sections"
  );
  assert(
    embed.fields?.some((field) => field.name === "🟥 Red"),
    "Side colour visible"
  );
  assert(
    embed.footer?.text.includes("/event-game registered"),
    "Copyable roster guidance"
  );
  const [pending] = eventGameLockEmbeds(
    {
      ...game,
      availabilityStatus: "CLOSING",
      audit: [],
      availability: rows.map((row, i) =>
        i === 0 ? { ...row, verified: false } : row
      ),
    },
    "lock"
  ).map((p) => p.toJSON());
  assertEqual(
    pending.color,
    presentationColour.warning,
    "Incomplete registration amber"
  );
  assert(
    pending.title?.includes("pending") &&
      pending.footer?.text.includes("Retry"),
    "No false lock success"
  );
  assert(
    pending.fields?.some((field) => field.value.includes("Unable to verify")),
    "Unknown not treated as empty"
  );
  const [partial] = eventGameLockEmbeds(game, "lock", 1, {
    message: "Retry /event-game rooms",
    incomplete: true,
  }).map((p) => p.toJSON());
  assertEqual(
    partial.color,
    presentationColour.warning,
    "Delivery failure amber"
  );
  assert(
    partial.fields?.some((field) =>
      field.name.includes("Announcement updates")
    ),
    "Announcement recovery preserved"
  );
  assert(
    partial.fields?.some((field) =>
      field.name.includes("Side rooms need attention")
    ),
    "Room recovery preserved"
  );
  const [legacy] = eventGameLockEmbeds({ ...game, audit: [] }, "close").map(
    (p) => p.toJSON()
  );
  assertEqual(
    legacy.title,
    "Registration closed",
    "Legacy close not labelled as roster lock"
  );
  const players = Array.from({ length: 600 }, (_, n) => ({
    ...player(String(n + 100), teams[0].id, sides[0].id),
    minecraftUsername: "Long_Name_" + String(n).padStart(6, "0"),
  }));
  const pages = eventGameLockEmbeds(
    {
      ...game,
      availability: [
        {
          teamId: a.teamId,
          verified: true,
          eligible: players,
          available: players,
        },
        ...rows.slice(1),
      ],
    },
    "lock"
  );
  assert(pages.length > 1, "Large roster paginated");
  assert(
    pages.every(
      (p) =>
        p.length <= 6000 &&
        p.toJSON().fields!.length <= 25 &&
        p.toJSON().fields!.every((field) => field.value.length <= 1024)
    ),
    "Discord limits respected"
  );
  const text = pages
    .flatMap((p) => p.toJSON().fields ?? [])
    .map((f) => f.value)
    .join("\n");
  assert(text.includes("Long\\_Name\\_000599"), "Last roster name retained");
});

test("locked rosters preserve original evidence and derive live substitutes and withdrawals", () => {
  const a = player("1", teams[0].id, sides[0].id);
  const b = player("2", teams[0].id, sides[0].id);
  const c = player("3", teams[0].id, sides[0].id);
  const original = fixture({
    status: "SCHEDULED",
    result: null,
    availability: [
      { teamId: a.teamId, verified: true, eligible: [a, b, c], available: [a] },
    ],
  });
  assert(!rosterLocked(original), "Legacy close does not activate reminders");
  const locked = {
    ...original,
    audit: [savedRosterAudit("LOCK_ROSTER", "actor")],
  };
  const live = rosterAvailability(
    locked,
    a.teamId,
    [a, b, c],
    new Set([b.discordUserId])
  );
  assertEqual(
    live.expected.map((p) => p.signupId).join(","),
    a.signupId,
    "Frozen expected"
  );
  assertEqual(
    live.withdrawn.map((p) => p.signupId).join(","),
    a.signupId,
    "Withdrawal"
  );
  assertEqual(
    live.substitutes.map((p) => p.signupId).join(","),
    b.signupId,
    "Late substitute"
  );
  const unknown = rosterAvailability(locked, a.teamId, [a, b, c], null);
  assert(
    !unknown.verified &&
      !unknown.withdrawn.length &&
      !unknown.substitutes.length,
    "Read failures are unknown"
  );
  const swapped = {
    ...locked,
    audit: [
      ...locked.audit,
      savedRosterAudit("SWAP_ROSTER", "actor", null, a, b),
    ],
  };
  assertEqual(
    effectiveRoster(swapped)
      .map((p) => p.signupId)
      .join(","),
    b.signupId,
    "Effective swap"
  );
  assertEqual(
    swapped.availability[0].available[0].signupId,
    a.signupId,
    "Original snapshot"
  );
  assertEqual(swapped.participants.length, 0, "Actual participation unchanged");
  const added = {
    ...locked,
    audit: [
      ...locked.audit,
      savedRosterAudit("ADD_ROSTER", "actor", null, undefined, [b, c]),
    ],
  };
  assertEqual(
    effectiveRoster(added)
      .map((p) => p.signupId)
      .join(","),
    [a, b, c].map((p) => p.signupId).join(","),
    "Late additions do not replace starters"
  );
  assertEqual(
    added.availability[0].available.length,
    1,
    "Frozen evidence retained"
  );
  rejects(() =>
    effectiveRoster({
      ...added,
      audit: [
        ...added.audit,
        savedRosterAudit("ADD_ROSTER", "actor", null, undefined, [b]),
      ],
    })
  );
  const reconfirmed = rosterAvailability(
    swapped,
    a.teamId,
    [a, b],
    new Set([a.discordUserId, b.discordUserId])
  );
  assertEqual(
    reconfirmed.substitutes.map((p) => p.signupId).join(","),
    a.signupId,
    "Replaced player can volunteer"
  );
  assertEqual(reconfirmed.withdrawn.length, 0, "Reconfirmed");
  const moved = rosterAvailability(
    swapped,
    a.teamId,
    [a],
    new Set([b.discordUserId])
  );
  assertEqual(
    moved.inconsistent.map((p) => p.signupId).join(","),
    b.signupId,
    "Moved player flagged"
  );
  rejects(() =>
    effectiveRoster({
      ...swapped,
      audit: [
        ...swapped.audit,
        savedRosterAudit("SWAP_ROSTER", "actor", null, a, c),
      ],
    })
  );
  const report = lockedRosterReport(swapped, [reconfirmed]);
  assert(
    report.includes("Effective Locked Roster") &&
      report.includes("Available substitutes"),
    "Separate report sections"
  );
});

test("side roster payload bounds long lists and labels incomplete evidence", () => {
  const players = Array.from({ length: 180 }, (_, i) => ({
    ...player(String(i), teams[0].id, sides[0].id),
    minecraftUsername: "LongUsername" + String(i).padStart(4, "0"),
  }));
  const game = fixture({
    status: "SCHEDULED",
    audit: [savedRosterAudit("LOCK_ROSTER", "organiser")],
    availability: [
      {
        teamId: teams[0].id,
        verified: true,
        eligible: players,
        available: players,
      },
    ],
  });
  const payload = sideRosterPayload(game, sides[0], ["role-id0", "role-id2"]);
  assert(
    payload.content.length <= 2000 && payload.content.includes("at least 180"),
    "Incomplete evidence labelled within message limit"
  );
  assertEqual(payload.files.length, 1, "Oversized roster attached in full");
  assertEqual(
    (payload.files[0].attachment as Buffer).toString().split("\n").length,
    180,
    "No truncation"
  );
});

test("attendance reminder window and persisted claims are conservative", () => {
  const now = new Date(1_000_000);
  const g = fixture({
    status: "SCHEDULED",
    result: null,
    scheduledAt: new Date(now.getTime() + 600_000),
    audit: [savedRosterAudit("LOCK_ROSTER", "actor")],
  });
  assert(reminderDue(g, now), "Ten-minute boundary inclusive");
  assert(!reminderDue(g, new Date(now.getTime() - 1)), "Not early");
  assert(!reminderDue(g, g.scheduledAt), "Never at start");
  assert(!reminderDue({ ...g, status: "IN_PROGRESS" }, now), "Never started");
  assert(!reminderDue({ ...g, status: "CANCELLED" }, now), "Never cancelled");
  assert(!reminderDue({ ...g, sides: [] }, now), "Requires sides");
  assert(!reminderDue({ ...g, audit: [] }, now), "Never legacy close");
  const claimed = {
    ...g,
    audit: [
      ...g.audit,
      savedRosterAudit(
        "ATTENDANCE_REMINDER_CLAIM",
        "bot",
        null,
        null,
        teams[0].id
      ),
    ],
  };
  assert(reminderClaimed(claimed, teams[0].id), "Claim survives restart");
  assert(!reminderClaimed(claimed, teams[1].id), "Other team unaffected");
});

test("event attendance scopes permanent channels, allied side rooms and ambiguous games", async () => {
  const game = fixture({ status: "SCHEDULED", result: null });
  const team = {
    ...teams[0],
    eventId: game.eventId,
    discordTextChannelId: "permanent-text",
  };
  const permanent = resolveAttendanceContext([game], [team], "permanent-text");
  assertEqual(permanent.ids.join(","), team.id, "Permanent team only");
  rejects(() =>
    resolveAttendanceContext(
      [game, { ...game, number: 2 }],
      [team],
      "permanent-text"
    )
  );
  rejects(() =>
    resolveAttendanceContext(
      [game],
      [{ ...team, eventId: "another-event" }],
      "permanent-text"
    )
  );
  rejects(() => resolveAttendanceContext([game], [team], "unrelated"));
  const room = {
    key: sides[0].id + ":text",
    token: "token",
    kind: "text",
    name: "side",
    categoryId: "category",
    roleIds: ["role1", "role2"],
    organiserId: "organiser",
    botId: "bot",
    channelId: "side-text",
    removed: false,
  };
  const withRoom = {
    ...game,
    audit: [savedRosterAudit("SIDE_ROOM", "actor", null, null, room)],
  };
  const side = resolveAttendanceContext([withRoom], [], "side-text");
  assertEqual(
    side.ids.join(","),
    sides[0].teams.map((t) => t.teamId).join(","),
    "Allies only"
  );
  assert(side.temporary, "Persisted side room selected");
  rejects(() =>
    resolveAttendanceContext(
      [
        {
          ...withRoom,
          audit: [
            ...withRoom.audit,
            savedRosterAudit("SIDE_ROOM", "actor", null, null, {
              ...room,
              removed: true,
            }),
          ],
        },
      ],
      [],
      "side-text"
    )
  );
  let membershipQuery = false;
  const db = {
    eventGame: { findMany: async () => [game] },
    eventTeam: { findMany: async () => [team] },
    eventTeamMembership: {
      findFirst: async () => {
        membershipQuery = true;
        return null;
      },
    },
  } as unknown as EventDatabase;
  const interaction = createChatInputInteraction("outsider", {
    guild: { id: "guild", available: true } as Guild,
    channelId: "permanent-text",
  });
  let error = "";
  try {
    await eventMissing(interaction, db);
  } catch (e) {
    error = String(e);
  }
  assert(
    membershipQuery && error.includes("Only current team members"),
    "Visibility alone never authorises attendance"
  );
});

test("event attendance counts only effective eligible starters and pings verified missing players", async () => {
  const teamId = teams[0].id,
    sideId = sides[0].id;
  const [present, missing, withdrawn, moved, unknown, inaccessible, sub] = [
    1, 2, 3, 4, 5, 6, 7,
  ].map((i) => player("20000000000000000" + i, teamId, sideId));
  const game = fixture({
    status: "SCHEDULED",
    result: null,
    availability: [
      {
        teamId,
        verified: true,
        eligible: [present, missing, withdrawn, moved, unknown, inaccessible],
        available: [present, missing, withdrawn, moved, unknown, inaccessible],
      },
    ],
    audit: [savedRosterAudit("LOCK_ROSTER", "actor")],
  });
  const live = rosterAvailability(
    game,
    teamId,
    [present, missing, withdrawn, unknown, inaccessible, sub],
    new Set(
      [present, missing, unknown, inaccessible, sub].map((p) => p.discordUserId)
    )
  );
  const team = { id: teamId, name: "Eggs", discordRoleId: "team-role" };
  const voice = { type: ChannelType.GuildVoice, id: "side-voice" };
  const text = { type: ChannelType.GuildText, id: "team-text" };
  const resources = {
    teamFor: () => team,
    permanent: (_team: unknown, kind: string) =>
      kind === "text" ? text : { ...voice, id: "permanent-voice" },
    sideRoom: () => voice,
  } as unknown as Awaited<ReturnType<typeof attendanceResources>>;
  const guild = {
    available: true,
    client: { isReady: () => true, options: { intents: { has: () => true } } },
    voiceStates: {
      cache: new Map([
        [present.discordUserId, { channelId: voice.id }],
        [sub.discordUserId, { channelId: voice.id }],
      ]),
    },
    members: {
      fetch: async ({ user }: { user: string | string[] }) => {
        if (Array.isArray(user)) return new Map();
        if (user === unknown.discordUserId)
          throw new Error("Member retrieval failed");
        return {
          id: user,
          roles: {
            cache: new Map(
              user === inaccessible.discordUserId ? [] : [["team-role", {}]]
            ),
          },
        };
      },
    },
  } as unknown as Guild;
  const a = await teamAttendance(guild, game, teamId, resources, live);
  assertEqual(a.voice.id, voice.id, "Side voice takes precedence");
  assertEqual(a.present.length, 1, "Substitute not counted as present");
  assertEqual(
    a.missing.map((p) => p.discordUserId).join(","),
    [missing, withdrawn].map((p) => p.discordUserId).join(","),
    "Only verified absence"
  );
  assertEqual(a.unknown.length, 1, "Unknown membership remains unknown");
  assertEqual(a.inaccessible.length, 1, "Missing team role flagged");
  assertEqual(a.row.inconsistent.length, 1, "Moved identity flagged");
  const manual = manualAttendanceMessages(game, a, () => true);
  assertEqual(manual.length, 1, "Concise public reminder");
  assertEqual(
    manual[0].allowedMentions.users.join(","),
    [missing, withdrawn].map((p) => p.discordUserId).join(","),
    "Manual reminder includes withdrawn locked starters"
  );
  assert(
    manual[0].content.includes("<@" + missing.discordUserId + ">"),
    "Actual user mention"
  );
  assert(
    !manual[0].content.includes("<@" + sub.discordUserId + ">"),
    "Substitutes never pinged"
  );
  assertEqual(
    manual[0].allowedMentions.parse.length,
    0,
    "Explicit user mentions only"
  );
  assertEqual(
    manualAttendanceMessages(game, a, () => false)[0].allowedMentions.users
      .length,
    0,
    "Players who joined are excluded"
  );
  const many = Array.from({ length: 130 }, (_, i) => ({
    ...missing,
    discordUserId: String(300000000000000000n + BigInt(i)),
  }));
  const pages = manualAttendanceMessages(
    game,
    { ...a, missing: many },
    () => true
  );
  assert(
    pages.every((page) => page.content.length <= 2000),
    "All reminder pages fit Discord limits"
  );
  assertEqual(
    pages.flatMap((page) => page.allowedMentions.users).length,
    130,
    "No missing starters silently truncated"
  );
  const payload = attendanceReminderPayload(game, a);
  assertEqual(
    payload?.ids.join(","),
    missing.discordUserId,
    "Only confirmed missing starter mentioned"
  );
  assert(
    payload?.content.includes("unverified identity") &&
      payload.content.includes("withdrew"),
    "Partial attendance evidence is explicit"
  );
  assertEqual(
    attendanceReminderPayload(game, a, () => false),
    null,
    "No ping if player joins before send"
  );
  const failedRead = await teamAttendance(
    guild,
    game,
    teamId,
    resources,
    rosterAvailability(game, teamId, live.eligible, null)
  );
  assertEqual(
    attendanceReminderPayload(game, failedRead),
    null,
    "Unknown reactions cannot produce pings"
  );
});

test("event game side rooms are private, persisted, retryable and cleaned up without touching team resources", async () => {
  const discord = createEventDiscordFixture("game-room-guild");
  let game = fixture({
    status: "SCHEDULED",
    result: null,
    availabilityStatus: "OPEN",
    deliveries: teams.map((team) => ({
      teamId: team.id,
      channelId: "text-" + team.id,
      roleId: "role-" + team.id,
      status: "READY" as const,
      messageId: "message-" + team.id,
      attemptId: null,
      attemptedAt: null,
    })),
  });
  const rows = teams.map((team) => ({
    ...team,
    eventId: game.eventId,
    discordRoleId: "role-" + team.id,
    discordTextChannelId: "text-" + team.id,
    discordVoiceChannelId: "voice-" + team.id,
    resourceOperation: null,
    event: {
      id: game.eventId,
      guildId: discord.guildId,
      state: "OPEN",
      teamsConfirmedAt: new Date(),
      draft: null,
    },
  }));
  const db = {
    eventGame: { findMany: async () => [game] },
    eventTeam: { findMany: async () => rows },
    eventSignup: { findMany: async () => [] },
    eventTeamMembership: { findMany: async () => [] },
    player: { findMany: async () => [] },
  } as any;
  const service = {
    get: async () => game,
    mutate: async (
      _guild: string,
      _event: string,
      _number: number,
      work: any
    ) =>
      work(
        {
          eventGame: {
            update: async ({ data }: any) => {
              game = {
                ...game,
                revision: game.revision + 1,
                audit: [...game.audit, data.audit.push],
              };
              return game;
            },
          },
        },
        game
      ),
  };
  const run = (clear = false) =>
    syncEventGameRooms(discord.guild, game, "organiser", clear, {
      db,
      service,
      create: discord.create,
    });
  const failed = async (work: () => Promise<unknown>) => {
    let failure = false;
    try {
      await work();
    } catch {
      failure = true;
    }
    assert(failure, "Expected failure");
  };
  try {
    for (const row of rows) discord.addRole(row.discordRoleId);
    discord.afterCreate = async () => {
      throw new Error("Lost acknowledgement");
    };
    await failed(() => run());
    assertEqual(gameRooms(game).length, 1, "Durable creation intent retained");
    assertEqual(gameRooms(game)[0].channelId, null, "Uncertain result");
    discord.afterCreate = undefined;
    const report = await run();
    assertEqual(
      discord.requests.length,
      4,
      "Recovered exact audit evidence, no duplicate POST"
    );
    assertEqual(gameRooms(game).length, 4, "One text and voice room per side");
    const red = gameRooms(game).find(
      (room) => room.key === sides[0].id + ":voice"
    )!;
    const redChannel = discord.channelMap.get(red.channelId);
    assertEqual(
      redChannel.name,
      "eggs-meramii",
      "Channel named after allied teams"
    );
    assertEqual(
      redChannel.permissionOverwrites.cache.get(discord.guildId).deny.bitfield,
      P.Connect,
      "Only Connect denied for everyone in new side VCs"
    );
    assertEqual(
      redChannel.permissionOverwrites.cache.get("role-id0").allow.bitfield,
      P.Connect,
      "Only Connect granted to allied roles in new side VCs"
    );
    assert(
      redChannel.permissionOverwrites.cache
        .get("role-id0")
        .allow.has(P.Connect),
      "Eggs can connect"
    );
    assert(
      redChannel.permissionOverwrites.cache
        .get("role-id2")
        .allow.has(P.Connect),
      "Meramii can connect"
    );
    assert(
      !redChannel.permissionOverwrites.cache.has("role-id1"),
      "Opponents not granted access"
    );
    assert(
      report.message.includes(red.channelId!),
      "Channel links in room response"
    );
    const announcement = gameAnnouncement(
      game,
      game.deliveries[0],
      discord.guildId
    ).toJSON();
    const ownLinks = announcement.fields?.find((field) =>
      field.name.includes("CHANNELS")
    )?.value;
    assert(ownLinks?.includes(red.channelId!), "Own side links included");
    assert(
      !ownLinks?.includes(
        gameRooms(game).find((room) => room.key === sides[1].id + ":voice")!
          .channelId!
      ),
      "Opponent links omitted"
    );
    const ctx = await loadGuildResources(discord.guild, db);
    assert(
      validRole(
        ctx,
        rows[0] as any,
        discord.roleMap.get("role-id0"),
        ownedIds(rows as any),
        rows as any
      ),
      "Verified room access does not break team role preflight"
    );
    await run();
    assertEqual(discord.requests.length, 4, "Repeated setup is idempotent");
    const sends: any[] = [],
      edits: any[] = [];
    let loseAcknowledgement = true;
    const textRooms = gameRooms(game).filter((room) => room.kind === "text");
    for (const room of textRooms) {
      const channel = discord.channelMap.get(room.channelId);
      const messages = new Collection<string, any>();
      channel.messages = {
        fetch: async (query: string | object) =>
          typeof query === "string" ? messages.get(query) : messages,
      };
      channel.send = async (payload: any) => {
        sends.push(payload);
        const message = {
          id: "roster-" + room.key,
          author: { id: room.botId },
          content: payload.content,
          attachments: new Collection(),
          edit: async (updated: any) => {
            edits.push(updated);
            message.content = updated.content;
            return message;
          },
        };
        messages.set(message.id, message);
        if (loseAcknowledgement) {
          loseAcknowledgement = false;
          throw new Error("Lost message acknowledgement");
        }
        return message;
      };
    }
    const lockedPlayers = teams.map((team, i) =>
      player(String(i + 1), team.id, "")
    );
    const replacement = player("9", teams[0].id, "");
    game = {
      ...game,
      revision: game.revision + 1,
      availabilityStatus: "CLOSED",
      availability: lockedPlayers.map((p) => ({
        teamId: p.teamId,
        verified: true,
        eligible: [p],
        available: [p],
      })),
      audit: [...game.audit, savedRosterAudit("LOCK_ROSTER", "organiser")],
    };
    const partial = await run();
    assert(
      partial.incomplete && partial.message.includes("need attention"),
      "Uncertain send reported"
    );
    assertEqual(sends.length, 2, "Other side notified despite uncertain send");
    assert(
      sends[0].content.includes("🟥 Red") &&
        sends[0].content.includes("```\nIGN1\nIGN3\n```"),
      "Red roster is colour-labelled and copyable"
    );
    assert(!sends[0].content.includes("IGN2"), "Opponent names omitted");
    assertEqual(
      sends[0].allowedMentions.roles.join(","),
      "role-id0,role-id2",
      "Only allied roles pinged"
    );
    assertEqual(
      sends[0].allowedMentions.parse.length,
      0,
      "No implicit mentions"
    );
    assert(sends[0].enforceNonce, "Transport deduplication enabled");
    const recovered = await run();
    assert(
      !recovered.incomplete &&
        recovered.message.includes("Locked roster messages synced: 2"),
      "Exact bot-authored message recovered"
    );
    assertEqual(sends.length, 2, "Retry never sends duplicate ping");
    game = {
      ...game,
      revision: game.revision + 1,
      audit: [
        ...game.audit,
        savedRosterAudit(
          "SWAP_ROSTER",
          "organiser",
          null,
          lockedPlayers[0],
          replacement
        ),
      ],
    };
    await run();
    assertEqual(sends.length, 2, "Swap edits instead of sending");
    assertEqual(edits.length, 1, "Only changed side updated");
    assert(
      edits[0].content.includes("IGN9") && !edits[0].content.includes("IGN1"),
      "Effective locked roster updated"
    );
    assertEqual(edits[0].allowedMentions.parse.length, 0, "No repeat mentions");
    game = { ...game, status: "COMPLETED" };
    redChannel.members.set("present", {});
    await failed(() => run());
    assertEqual(
      gameRooms(game).length,
      4,
      "Occupied voice prevents room cleanup"
    );
    redChannel.members.clear();
    discord.failDelete.add(red.channelId);
    await failed(() => run());
    assert(
      gameRooms(game).some((room) => room.channelId === red.channelId),
      "Failed cleanup retains ownership"
    );
    discord.failDelete.clear();
    await run();
    assertEqual(
      gameRooms(game).length,
      0,
      "Terminal cleanup removes tracked rooms"
    );
    assert(discord.roleMap.has("role-id0"), "Permanent team role preserved");
    assert(
      discord.channelMap.has(discord.category.id),
      "Event category preserved"
    );
  } finally {
    discord.restore();
  }
});

test("event game summaries omit routine diagnostics and preserve explicit recovery evidence", () => {
  const g = fixture({
    title: "@everyone <@123>",
    type: "PRACTICE",
    status: "SCHEDULED",
    availabilityStatus: "OPEN",
    result: null,
    sides: [],
    invitedTeams: [{ teamId: "id0", name: "eggs" }],
    deliveries: [
      {
        teamId: "id0",
        channelId: "private-channel",
        roleId: "private-role",
        status: "SENDING",
        messageId: null,
        attemptId: "private-attempt",
        attemptedAt: new Date(1),
      },
    ],
    revision: 42,
  });
  const summary = gameSummary(g);
  assert(
    summary.includes("Practice game") && summary.includes("<t:0:f>"),
    "Readable status and Discord time"
  );
  assert(
    summary.includes("Needs verification") &&
      summary.includes("/event-game view"),
    "Uncertain delivery remains actionable"
  );
  assert(
    !/private-attempt|Revision:|Actual start:|UNRECORDED|@everyone|<@123>/.test(
      summary
    ),
    "No diagnostics or unintended mentions"
  );
  assert(
    gameView(g).includes("private-attempt") &&
      gameView(g).includes("Revision: 42"),
    "Explicit diagnostics retain recovery tokens"
  );
  assert(
    !gameHistorySummary(g).includes("Unrecorded"),
    "History omits an unknown result"
  );
  const completed = gameSummary(fixture());
  assert(
    completed.includes("**Result**") && completed.includes("Win"),
    "Known result is visible"
  );
});

test("roster commands default to the newest scheduled game and respect explicit game numbers", async () => {
  const originalList = eventGameService.list;
  const originalGet = eventGameService.get;
  const older = fixture({ number: 1, status: "SCHEDULED" });
  const newest = fixture({ number: 3, status: "SCHEDULED" });
  try {
    eventGameService.list = async (guildId, eventId, where) => {
      assertEqual(guildId, "guild", "Guild scoped");
      assertEqual(eventId, "event", "Event scoped");
      assertEqual(where?.status, "SCHEDULED", "Only scheduled games");
      return [newest, older];
    };
    eventGameService.get = async (_guildId, _eventId, number) => {
      assertEqual(number, 1, "Explicit number preserved");
      return older;
    };
    assertEqual(
      (await resolveRosterGame("guild", "event", null)).number,
      3,
      "Latest scheduled game"
    );
    assertEqual(
      (await resolveRosterGame("guild", "event", 1)).number,
      1,
      "Explicit older game"
    );
    assertEqual(
      gameNumberChoices([newest, older], "")[0].value,
      3,
      "Newest first in autocomplete"
    );
    eventGameService.list = async () => [];
    let rejected = false;
    try {
      await resolveRosterGame("guild", "event", null);
    } catch {
      rejected = true;
    }
    assert(rejected, "No scheduled game fails safely");
  } finally {
    eventGameService.list = originalList;
    eventGameService.get = originalGet;
  }
});

test("swap autocomplete uses locked starters and verified same-team substitutes", async () => {
  const starter = player("1", teams[0].id, sides[0].id);
  const renamed = { ...starter, minecraftUsername: "CurrentIGN" };
  const sub = player("2", teams[0].id, sides[0].id);
  const opponent = player("3", teams[1].id, sides[1].id);
  const game = fixture({
    status: "SCHEDULED",
    number: 3,
    result: null,
    audit: [savedRosterAudit("LOCK_ROSTER", "organiser")],
    availability: [
      {
        teamId: starter.teamId,
        verified: true,
        eligible: [starter, sub],
        available: [starter],
      },
      {
        teamId: opponent.teamId,
        verified: true,
        eligible: [opponent],
        available: [opponent],
      },
    ],
  });
  let verified = true;
  let liveCalls = 0;
  const reads = {
    eligibility: async () => [{ eligible: [renamed, sub, opponent] }] as any,
    live: async (_guild: Guild, g: EventGame, ids?: string[]) => {
      liveCalls++;
      assertEqual(
        ids?.join(","),
        starter.teamId,
        "Only outgoing player's team queried"
      );
      return [
        rosterAvailability(
          g,
          starter.teamId,
          [renamed, sub],
          verified ? new Set([sub.discordUserId]) : null
        ),
      ];
    },
  };
  const guild = {} as Guild;
  const outgoing = await swapPlayerChoices(
    guild,
    game,
    "out",
    "current",
    null,
    reads
  );
  assertEqual(outgoing.length, 1, "Current IGN of locked starter suggested");
  assert(
    outgoing[0].name.includes("eggs") && outgoing[0].name.includes("Game #3"),
    "Team and game visible"
  );
  assertEqual(
    swapPlayerInput(game, outgoing[0].value),
    starter.signupId,
    "Stable signup identity"
  );
  assertEqual(
    swapPlayerInput(game, "IGN1"),
    "IGN1",
    "Manual input remains supported"
  );
  rejects(() =>
    swapPlayerInput({ ...game, id: "different" }, outgoing[0].value)
  );
  assertEqual(
    (await swapPlayerChoices(guild, game, "in", "", null, reads)).length,
    0,
    "Choose outgoing player first"
  );
  assertEqual(liveCalls, 0, "No unnecessary reaction reads");
  const incoming = await swapPlayerChoices(
    guild,
    game,
    "in",
    "",
    outgoing[0].value,
    reads
  );
  assertEqual(incoming.length, 1, "Only verified substitute suggested");
  assertEqual(
    swapPlayerInput(game, incoming[0].value),
    sub.signupId,
    "Substitute identity"
  );
  verified = false;
  assertEqual(
    (await swapPlayerChoices(guild, game, "in", "", outgoing[0].value, reads))
      .length,
    0,
    "Unknown reactions never presented as available"
  );
  assertEqual(
    (
      await swapPlayerChoices(
        guild,
        { ...game, status: "COMPLETED" },
        "out",
        "",
        null,
        reads
      )
    ).length,
    0,
    "Terminal games excluded"
  );
  const builder = new EventGameCommand().data
    .toJSON()
    .options?.find((o) => o.name === "swap") as any;
  for (const name of ["out", "in", "game"])
    assert(
      builder.options.find((o: any) => o.name === name)?.autocomplete,
      name + " autocomplete registered"
    );
  assert(
    !builder.options.find((o: any) => o.name === "game").required,
    "Game optional"
  );
});

test("colour fields select allies without advanced syntax and preserve compatibility", () => {
  const options = (values: Record<string, string>) => ({
    getString: (key: string) => values[key] ?? null,
  });
  const input = sideSelectionInput(
    options({
      red: "wized",
      red_ally: "banting",
      blue: "meramii",
      blue_ally: "eggs",
    })
  );
  assertEqual(
    input,
    "red=wized+banting|blue=meramii+eggs",
    "Colour fields translate to the existing parser"
  );
  assertEqual(
    parseGameSides(input, teams)[0].teams.length,
    2,
    "Allied teams resolved"
  );
  assertEqual(
    sideSelectionInput(options({ sides: input })),
    input,
    "Legacy syntax preserved"
  );
  assertEqual(
    sideSelectionInput(
      options({ red: "wized, banting", blue: "eggs", green: "meramii" })
    ),
    "red=wized+banting|blue=eggs|green=meramii",
    "Extra allies and three sides"
  );
  rejects(() => sideSelectionInput(options({ sides: input, red: "eggs" })));
  rejects(() =>
    sideSelectionInput(options({ red_ally: "wized", blue: "eggs" }))
  );
  rejects(() => sideSelectionInput(options({ red: "wized" })));
  rejects(() =>
    parseGameSides(
      sideSelectionInput(options({ red: "eggs", blue: "eggs" })),
      teams
    )
  );
  assertEqual(
    sideTeamChoices(teams, "wized, b", ["eggs"])[0].value,
    "wized, banting",
    "Autocomplete appends the selected ally"
  );
  assertEqual(
    sideTeamChoices(teams, "", ["eggs", "id1"]).length,
    2,
    "Already selected teams omitted"
  );
  const sub = new EventGameCommand().data
    .toJSON()
    .options?.find((o) => o.name === "sides") as any;
  assert(
    sub.options.find((o: any) => o.name === "red_ally")?.autocomplete,
    "Individual allies have autocomplete"
  );
  assert(
    !sub.options.find((o: any) => o.name === "sides").required,
    "Legacy syntax optional"
  );
});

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
test("event announcement supports natural times, explicit offsets and multi-class autocomplete", () => {
  const now = new Date(2026, 11, 12, 18, 0);
  const tonight = parseAnnouncementTime("9 pm", now)!;
  assertEqual(tonight.getHours(), 21, "Natural time uses bot timezone");
  assertEqual(tonight.getDate(), 12, "Tonight");
  assertEqual(
    parseAnnouncementTime("tomorrow 7pm", now)?.getDate(),
    13,
    "Tomorrow"
  );
  assertEqual(
    parseAnnouncementTime("2026-12-12T21:00:00+01:00", now)?.toISOString(),
    "2026-12-12T20:00:00.000Z",
    "ISO offset preserved"
  );
  assertEqual(
    parseAnnouncementTime("not a time", now),
    null,
    "Invalid time rejected"
  );
  assert(
    announcementMapChoices("andorra", false).some(
      (o) => o.value === "andorra1v1"
    ),
    "Known map autocomplete"
  );
  assert(
    announcementClassChoices("SCOUT, swa").some(
      (o) => o.value === "SCOUT, SWAPPER"
    ),
    "Autocomplete preserves previous bans"
  );
  assertEqual(
    parseAnnouncementClasses("scout, SWAPPER, scout")?.join(","),
    "SCOUT,SWAPPER",
    "Validated deduplicated classes"
  );
  assertEqual(
    parseAnnouncementClasses("fake-class"),
    null,
    "Invalid class rejected"
  );
  assertEqual(parseAnnouncementClasses("None")?.length, 0, "No bans");
});
test("event announce forwards parsed time and selected rules to persistent scheduling", async () => {
  const original = eventGameService.schedule;
  const stop = new Error("stop before Discord delivery");
  let captured: Parameters<typeof eventGameService.schedule>[3] | undefined;
  eventGameService.schedule = async (_guildId, _eventId, _actor, input) => {
    captured = input;
    throw stop;
  };
  const run = async (strings: Record<string, string>) => {
    const i = createChatInputInteraction("organiser", {
      subcommand: "announce",
      guild: { id: "guild" } as any,
      strings,
    });
    try {
      await executeEventGame(i, { id: "cup", guildId: "guild" } as any);
    } catch (error) {
      return error;
    }
    return null;
  };
  try {
    const base = { type: "PRACTICE", time: "9 pm", map: "Coastal" };
    assertEqual(
      await run({
        ...base,
        banned_classes: "scout, swapper",
        phase_5_type: "Double",
        settings: "No rush",
      }),
      stop,
      "Reached persistent scheduling"
    );
    assertEqual(captured?.scheduledAt.getHours(), 21, "Natural time forwarded");
    assertEqual(
      captured?.settings,
      "Banned classes: SCOUT, SWAPPER\nPhase 5: Double damage\nNo rush",
      "Rules saved alongside other settings"
    );
    assertEqual(captured?.sides, "", "All-team invitation still default");
    captured = undefined;
    const invalid = await run({ ...base, banned_classes: "fake-class" });
    assert(
      invalid instanceof Error &&
        invalid.message.includes("Unrecognised banned class"),
      "Invalid class rejected before scheduling"
    );
    assertEqual(captured, undefined, "No invalid announcement persisted");
  } finally {
    eventGameService.schedule = original;
  }
});
test("announcement confirmation summarises actual delivery and keeps technical diagnostics out of the embed", async () => {
  const g = fixture({
    title: "",
    type: "PRACTICE",
    status: "SCHEDULED",
    availabilityStatus: "OPEN",
    sides: [],
    invitedTeams: sides.flatMap((s) => s.teams),
    deliveries: teams.map((t) => ({
      teamId: t.id,
      channelId: "channel-" + t.id,
      roleId: "role-" + t.id,
      status: "READY",
      messageId: "message-" + t.id,
      attemptId: "private-attempt",
      attemptedAt: null,
    })),
  });
  const embed = eventGameAnnouncementSummary(g).toJSON();
  assertEqual(embed.title, "✅ Practice game #1", "Natural game title");
  assert(
    embed.description?.includes("Announced to all 4 teams"),
    "Complete delivery confirmed"
  );
  assert(
    !embed.fields?.some((f) => f.name.includes("Teams notified")),
    "Successful delivery is not repeated in a diagnostic field"
  );
  assert(
    embed.footer?.text.includes("/event-game registered"),
    "Useful next step"
  );
  assert(
    !/message-id|private-attempt|Revision:|Actual start:|Last audited change/.test(
      JSON.stringify(embed)
    ),
    "No diagnostic data"
  );

  const incomplete = fixture({
    ...g,
    deliveries: g.deliveries.map((d, index) => ({
      ...d,
      status: (["READY", "SENT", "SENDING", "PENDING"] as const)[index],
    })),
  });
  const warning = eventGameAnnouncementSummary(incomplete).toJSON();
  assert(
    warning.description?.includes("1 of 4 teams"),
    "Partial delivery not reported as success"
  );
  assert(
    warning.fields?.some((f) => f.name.includes("reaction missing")),
    "Reaction failure visible"
  );
  assert(
    warning.fields?.some((f) => f.name.includes("verification")),
    "Uncertain send visible"
  );
  assert(
    warning.footer?.text.includes("/event-game view"),
    "Uncertain send directs to recovery diagnostics"
  );
  const retry = eventGameAnnouncementSummary({
    ...incomplete,
    deliveries: incomplete.deliveries.filter((d) => d.status !== "SENDING"),
  }).toJSON();
  assert(
    retry.footer?.text.includes("/event-game publish"),
    "Safe retries suggested"
  );
  const failed = eventGameAnnouncementSummary(
    g,
    "Channel unavailable"
  ).toJSON();
  assert(
    failed.description?.includes("Game saved") &&
      failed.description.includes("Channel unavailable") &&
      !failed.description.includes("Announced to all"),
    "Delivery error is not success"
  );
  assert(
    !failed.fields?.some((f) => f.name.includes("Teams notified")),
    "Stale delivery counts omitted"
  );

  const originalSchedule = eventGameService.schedule;
  const originalGet = eventGameService.get;
  try {
    eventGameService.schedule = async () => g;
    eventGameService.get = async () => g;
    const i = createChatInputInteraction("organiser", {
      subcommand: "announce",
      guild: { id: "guild" } as any,
      strings: { type: "PRACTICE", time: "9 pm", map: "Coastal" },
    });
    assertEqual(
      await executeEventGame(i, { id: "cup", guildId: "guild" } as any),
      null,
      "Embed sent directly"
    );
    assertEqual(i.replies.length, 1, "No extra diagnostic reply");
    assertEqual(
      i.replies[0].payload.embeds[0].toJSON().title,
      embed.title,
      "Announce uses clean confirmation"
    );
    assertEqual(
      i.replies[0].payload.allowedMentions.parse.length,
      0,
      "No accidental pings"
    );
  } finally {
    eventGameService.schedule = originalSchedule;
    eventGameService.get = originalGet;
  }
});

test("event game recovery refreshes only verified saved announcements without resending or changing reactions", async () => {
  const g = fixture({
    status: "SCHEDULED",
    availabilityStatus: "OPEN",
    deliveries: teams.map((t, index) => ({
      teamId: t.id,
      channelId: "channel-" + t.id,
      roleId: "role-" + t.id,
      status: (["READY", "READY", "SENDING", "PENDING"] as const)[index],
      messageId: index < 2 ? "message-" + t.id : null,
      attemptId: "attempt-" + t.id,
      attemptedAt: null,
    })),
  });
  const edits: string[] = [];
  const reads: string[] = [];
  let sends = 0;
  let reactions = 0;
  const guild = {
    id: "guild",
    client: { user: { id: "bot" } },
    channels: {
      fetch: async (id: string) => {
        reads.push(id);
        return {
          isTextBased: () => true,
          isThread: () => false,
          send: async () => {
            sends++;
          },
          messages: {
            fetch: async () => ({
              author: { id: "bot" },
              // Second message belongs to a different team and must never be edited.
              embeds: [gameAnnouncement(g, g.deliveries[0], "guild").toJSON()],
              react: async () => {
                reactions++;
              },
              edit: async (payload: any) => {
                edits.push(id);
                assertEqual(
                  payload.allowedMentions.parse.length,
                  0,
                  "No new pings"
                );
                assert(
                  payload.embeds[0].toJSON().description.includes("React"),
                  "Updated saved registration state"
                );
              },
            }),
          },
        };
      },
    },
  } as any;
  const originalGet = eventGameService.get;
  const originalMutate = eventGameService.mutate;
  try {
    eventGameService.get = async () => g;
    eventGameService.mutate = async () => {
      throw new Error("Unexpected write");
    };
    const run = (strings: Record<string, string> = {}) =>
      executeEventGame(
        createChatInputInteraction("organiser", {
          subcommand: "recover",
          guild,
          integers: { game: 1 },
          strings,
        }),
        { id: "event", guildId: "guild" } as any
      );
    const result = await run();
    assert(
      result?.includes("Refreshed 1 of 2 saved announcements"),
      "Partial restoration reported"
    );
    assert(
      result?.includes("/event-game publish"),
      "Pending delivery guidance"
    );
    assert(
      result?.includes("still need verification"),
      "Uncertain POST requires explicit verification"
    );
    assertEqual(
      edits.join(","),
      "channel-id0",
      "Only exact original message edited"
    );
    assertEqual(
      reads.join(","),
      "channel-id0,channel-id1",
      "Uncertain and pending deliveries not read"
    );
    assertEqual(sends, 0, "No announcements resent");
    assertEqual(reactions, 0, "Existing reactions untouched");
    let rejected = false;
    try {
      await run({ team: "eggs" });
    } catch {
      rejected = true;
    }
    assert(rejected, "Incomplete explicit recovery request rejected");
  } finally {
    eventGameService.get = originalGet;
    eventGameService.mutate = originalMutate;
  }
});

test("event game command and announcement presentation include required classification and alliance instructions", () => {
  const json = new EventGameCommand().data.toJSON();
  const announce = json.options?.find((o) => o.name === "announce") as any;
  assert(
    announce.options.find((o: any) => o.name === "map").autocomplete,
    "Map autocomplete registered"
  );
  assert(
    announce.options.find((o: any) => o.name === "banned_classes").autocomplete,
    "Class autocomplete registered"
  );
  assertEqual(
    announce.options.find((o: any) => o.name === "phase_5_type").choices.length,
    3,
    "Damage choices registered"
  );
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
  const embed = gameAnnouncement(g, delivery, "guild").toJSON();
  assert(embed.title?.includes("Practice"), "Classification in embed");
  assertEqual(embed.color, 0x00ff7f, "Normal announcement colour");
  assert(
    embed.fields?.some(
      (f) => f.name.includes("Your side") && f.value.includes("meramii")
    ) && embed.description?.includes("✅"),
    "Alliance and checkmark instructions"
  );
  assert(
    !embed.footer && !JSON.stringify(embed).includes("EVENT_GAME:v1"),
    "No visible technical marker"
  );
  assert(
    embed.fields?.some((f) => f.name.includes("TIME")) &&
      embed.fields?.some((f) => f.name.includes("MAP")),
    "Shared announcement fields"
  );
  const invitedTeams = sides.flatMap((s) => s.teams);
  const pending = fixture({
    title: "",
    sides: [],
    teamIds: [],
    invitedTeams,
    status: "SCHEDULED",
    availabilityStatus: "OPEN",
    result: null,
  });
  const invitation = gameAnnouncement(pending, delivery, "guild").toJSON();
  assertEqual(
    invitation.title,
    "🎉 Official game #1",
    "No empty title separator"
  );
  assert(
    invitation.description?.includes("Teams will be decided") &&
      invitation.description?.includes("✅"),
    "Availability-first invite"
  );
  assert(
    !invitation.fields?.some((f) => f.name.includes("FORMAT")),
    "No TBD format field"
  );
  assertEqual(
    invitation.url,
    embed.url,
    "Delivery identity survives presentation changes"
  );
  assert(
    gameAnnouncement(pending, { ...delivery, teamId: "id1" }, "guild").toJSON()
      .url !== invitation.url,
    "Different team has distinct identity"
  );
  const longSettings = gameAnnouncement(
    { ...pending, settings: "x".repeat(1200) },
    delivery,
    "guild"
  ).toJSON();
  assert(
    longSettings.description?.includes("x".repeat(1200)),
    "Long settings remain complete"
  );
  const closed = gameAnnouncement(
    { ...pending, availabilityStatus: "CLOSED", status: "COMPLETED" },
    delivery,
    "guild"
  ).toJSON();
  assert(
    closed.description?.includes("Registration is closed.") &&
      !closed.description.includes("React with"),
    "Closed registration does not solicit reactions"
  );
  const p = player("invite", "id0", "");
  const rows = [
    { teamId: "id0", verified: true, eligible: [p], available: [p] },
  ];
  assert(
    availabilityReport(pending, rows).includes("eggs: 1/1"),
    "Invited team report"
  );
  const selected = fixture({
    invitedTeams,
    sides: parseGameSides("wized|banting", teams),
    teamIds: ["id1", "id3"],
    availability: rows,
  });
  assert(
    gameAnnouncement(selected, delivery, "guild")
      .toJSON()
      .description?.includes("not currently selected"),
    "Excluded team receives clear update"
  );
  assert(
    availabilityReport(selected, rows).includes("eggs (not selected): 1/1"),
    "Unselected team availability retained"
  );
  assert(
    gameCsv([selected])["availability.csv"].includes("IGNinvite"),
    "Unselected availability exported"
  );
});
test("registered event game report lists only verified registered players and identifies unknown teams", () => {
  const invitedTeams = sides.flatMap((s) => s.teams);
  const g = fixture({
    invitedTeams,
    sides: [],
    teamIds: [],
    availabilityStatus: "OPEN",
    number: 7,
  });
  const registered = player("registered", "id0", "");
  const absent = player("absent", "id0", "");
  const unknown = player("unknown", "id1", "");
  const report = registeredGameReport(g, [
    {
      teamId: "id0",
      verified: true,
      eligible: [registered, absent],
      available: [registered],
    },
    {
      teamId: "id1",
      verified: false,
      eligible: [unknown],
      available: [unknown],
    },
    { teamId: "id2", verified: true, eligible: [], available: [] },
    { teamId: "id3", verified: true, eligible: [], available: [] },
  ]);
  assert(
    report.includes("Game #7") &&
      report.includes("eggs (1)") &&
      report.includes("\n```\nIGNregistered\n```"),
    "Registered team and copyable player list shown"
  );
  assert(
    !report.includes("IGNabsent") && !report.includes("IGNunknown"),
    "Non-registered and unverified names excluded"
  );
  assert(
    report.includes("Total registered: at least 1") &&
      report.includes("wized (unknown)"),
    "Unknown is not zero"
  );
  assert(report.includes("meramii (0)"), "Verified empty teams visible");
  assert(
    registeredGameReport(
      fixture({ availabilityStatus: "CANCELLED" }),
      []
    ).includes("Registration cancelled"),
    "Cancelled registrations not shown"
  );
});
test("registered report combines allied teams in copyable side lists and retains unselected teams", () => {
  const g = fixture({
    sides: parseGameSides("blue=eggs+wized|red=meramii", teams),
    invitedTeams: teams.map((t) => ({ teamId: t.id, name: t.name })),
  });
  const a = { ...player("a", "id0", "A"), minecraftUsername: "_Mxcr0" };
  const b = { ...player("b", "id1", "A"), minecraftUsername: "Sun_Nika_" };
  const c = player("c", "id2", "B");
  const d = player("d", "id3", "");
  const report = registeredGameReport(g, [
    { teamId: "id0", verified: true, eligible: [a], available: [a] },
    { teamId: "id1", verified: true, eligible: [b], available: [b, a] },
    { teamId: "id2", verified: false, eligible: [c], available: [c] },
    { teamId: "id3", verified: true, eligible: [d], available: [d] },
  ]);
  assert(
    report.includes("**Blue (2)**\n```\n_Mxcr0\nSun_Nika_\n```"),
    "One block per side, exact names and no duplicates"
  );
  assert(
    report.includes(
      "**Red (unknown)**\nUnable to verify registrations: meramii."
    ) && !report.includes("IGNc"),
    "Unverified side remains unknown"
  );
  assert(
    report.includes("**banting — not selected (1)**\n```\nIGNd\n```") &&
      report.includes("Total registered: at least 3"),
    "Unselected team and total retained"
  );
});

test("registered response keeps long copyable lists intact across Discord messages", async () => {
  const names = Array.from({ length: 240 }, (_, index) => ({
    ...player(String(index), "id0", "A"),
    minecraftUsername: "Player_" + String(index).padStart(9, "0"),
  }));
  const malformed = {
    ...player("bad", "id0", "A"),
    minecraftUsername: "bad\n```@everyone",
  };
  const report = registeredGameReport(fixture(), [
    {
      teamId: "id0",
      verified: true,
      eligible: names,
      available: [...names, malformed],
    },
  ]);
  assert(
    report.includes("Red (at least 241)") &&
      report.includes("Unable to verify registrations: meramii.") &&
      report.includes("invalid saved Minecraft names"),
    "Partial side and malformed names explicitly reported"
  );
  const i = createChatInputInteraction("organiser", {
    subcommand: "registered",
  });
  i.followUp = async (payload) => {
    i.replies.push({ type: "followUp", payload });
    return {} as Awaited<ReturnType<typeof i.followUp>>;
  };
  await respondToGameReport(i, report);
  assert(i.replies.length > 1, "Large roster paginated");
  const copied: string[] = [];
  for (const { payload } of i.replies) {
    const content = payload.content as string;
    assert(
      content.length <= 2000 &&
        payload.allowedMentions.parse.length === 0 &&
        !content.includes("@everyone"),
      "Safe Discord content limits and mentions"
    );
    const blocks = [...content.matchAll(/```\n([\s\S]*?)\n```/g)];
    assertEqual(
      (content.match(/```/g) ?? []).length,
      blocks.length * 2,
      "Every page has complete code blocks"
    );
    for (const block of blocks) copied.push(...block[1].split("\n"));
  }
  assertEqual(
    copied.join("\n"),
    names.map((p) => p.minecraftUsername).join("\n"),
    "Every valid name copied exactly once and in order"
  );
});

test("current event game lookup is guild/event scoped and selects the latest active game", async () => {
  const game = fixture({ number: 7, status: "SCHEDULED" });
  let query: any;
  let result: EventGame | null = game;
  const service = new EventGameService({
    eventGame: {
      findFirst: async (args: unknown) => {
        query = args;
        return result;
      },
    },
  } as any);
  assertEqual(
    (await service.current("guild", "event")).number,
    7,
    "Latest game returned"
  );
  assertEqual(query.where.eventId, "event", "Event scope");
  assertEqual(query.where.event.guildId, "guild", "Guild scope");
  assertEqual(
    query.where.status.in.join(","),
    "SCHEDULED,IN_PROGRESS",
    "Only active games"
  );
  assertEqual(query.orderBy.number, "desc", "Newest announcement first");
  result = null;
  let error: unknown;
  try {
    await service.current("guild", "event");
  } catch (e) {
    error = e;
  }
  assert(
    error instanceof Error && error.message.includes("No current event game"),
    "No silent fallback to history"
  );
});
test("registered command defaults to current game and accepts an explicit game number", async () => {
  const originalCurrent = eventGameService.current;
  const originalGet = eventGameService.get;
  const p = player("registered", "id0", "A");
  const game = fixture({
    number: 7,
    availability: [
      { teamId: "id0", verified: true, eligible: [p], available: [p] },
    ],
  });
  let calls = "";
  try {
    eventGameService.current = async (guild, event) => {
      calls += "current:" + guild + ":" + event;
      return game;
    };
    eventGameService.get = async (_guild, _event, number) => {
      calls += "get:" + number;
      return { ...game, number };
    };
    const run = (gameNumber?: number, subcommand = "registered") =>
      executeEventGame(
        createChatInputInteraction("organiser", {
          subcommand,
          guild: { id: "guild" } as any,
          integers: gameNumber == null ? {} : { game: gameNumber },
        }),
        { guildId: "guild", id: "event" } as any
      );
    const report = await run();
    assert(
      report?.includes("Game #7") && report.includes("IGNregistered"),
      "Current registered players"
    );
    assertEqual(calls, "current:guild:event", "No explicit game needed");
    assert((await run(3))?.includes("Game #3"), "Explicit game supported");
    assert(
      (await run(4, "availability"))?.includes("Game #4"),
      "Stale availability command still routed"
    );
    assertEqual(calls, "current:guild:eventget:3get:4", "Correct game lookup");
    const command = new EventGameCommand().data
      .toJSON()
      .options?.find((o) => o.name === "registered") as any;
    assert(
      command && !command.options.find((o: any) => o.name === "game").required,
      "Game number is optional"
    );
  } finally {
    eventGameService.current = originalCurrent;
    eventGameService.get = originalGet;
  }
});
test("event-game routes organiser commands and autocomplete independently of Friendly War recovery", async () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  const event = {
    id: "cup",
    guildId: "guild",
    title: "Winter Cup",
    state: "OPEN",
  } as any;
  const originalGet = eventService.get;
  const originalList = eventService.list;
  const originalGames = eventGameService.list;
  const originalEnter = GameRecoveryCoordinator.enterOperation;
  let gameReads = 0,
    eventReads = 0,
    recoveryCalls = 0;
  const member = {
    roles: { cache: new Set([ConfigManager.getConfig().roles.organiserRole]) },
  };
  const guild = {
    id: "guild",
    members: { cache: new Map([["organiser", member]]) },
  };
  const make = (user: string, autocomplete = false, legacy = false) => {
    const i = createChatInputInteraction(user, {
      subcommand: "history",
      commandName: legacy ? "event" : "event-game",
      strings: { event: "cup" },
    }) as any;
    i.user.tag = user;
    Object.assign(i, {
      guild,
      guildId: guild.id,
      member: guild.members.cache.get(user),
      inGuild: () => true,
      isChatInputCommand: () => !autocomplete,
      isAutocomplete: () => autocomplete,
      isButton: () => false,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      respond: async (choices: unknown) =>
        i.replies.push({ type: "autocomplete", payload: choices }),
    });
    i.options.getSubcommandGroup = () => (legacy ? "game" : null);
    i.options.getFocused = () => ({ name: "event", value: "winter" });
    return i;
  };
  try {
    GameRecoveryCoordinator.enterOperation = () => {
      recoveryCalls++;
      return null;
    };
    eventService.get = async (guildId, id) => {
      assertEqual(guildId, guild.id, "Guild-scoped event");
      assertEqual(id, event.id, "Explicit event selection");
      return event;
    };
    eventService.list = async () => {
      eventReads++;
      return [event];
    };
    eventGameService.list = async (guildId, eventId) => {
      assertEqual(guildId, guild.id, "Guild-scoped games");
      assertEqual(eventId, event.id, "Event-scoped games");
      gameReads++;
      return [];
    };
    const authorised = make("organiser");
    await handler.handleInteraction(authorised);
    assert(
      authorised.replies.some(
        (r: any) => r.payload?.content === "No matching event games."
      ),
      "New command executes match history"
    );
    const legacy = make("organiser", false, true);
    await handler.handleInteraction(legacy);
    assert(
      legacy.replies.some(
        (r: any) => r.payload?.content === "No matching event games."
      ),
      "Stale command still executes safely"
    );
    const denied = make("player");
    await handler.handleInteraction(denied);
    assert(
      denied.replies.some((r: any) =>
        r.payload?.content?.includes("do not have permission")
      ),
      "Non-organisers denied"
    );
    assertEqual(gameReads, 2, "Only authorised requests read games");
    const autocomplete = make("organiser", true);
    await handler.handleInteraction(autocomplete);
    assertEqual(
      autocomplete.replies[0].payload[0].value,
      "cup",
      "Event autocomplete works"
    );
    const mapAutocomplete = make("organiser", true);
    mapAutocomplete.options.getFocused = () => ({
      name: "map",
      value: "andorra",
    });
    await handler.handleInteraction(mapAutocomplete);
    assert(
      mapAutocomplete.replies[0].payload.some(
        (o: any) => o.value === "andorra1v1"
      ),
      "Map autocomplete routes without event DB reads"
    );
    const classAutocomplete = make("organiser", true);
    classAutocomplete.options.getFocused = () => ({
      name: "banned_classes",
      value: "scout, swa",
    });
    await handler.handleInteraction(classAutocomplete);
    assert(
      classAutocomplete.replies[0].payload.some(
        (o: any) => o.value === "SCOUT, SWAPPER"
      ),
      "Class autocomplete routes"
    );
    const deniedAutocomplete = make("player", true);
    await handler.handleInteraction(deniedAutocomplete);
    assertEqual(
      deniedAutocomplete.replies[0].payload.length,
      0,
      "Unauthorised autocomplete returns no events"
    );
    assertEqual(eventReads, 1, "No unauthorised event listing");
    assertEqual(
      recoveryCalls,
      0,
      "Event operations do not enter ordinary game recovery"
    );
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
    embeds: [gameAnnouncement(g, d, "guild").toJSON()],
    reactions: { cache: { find: () => reaction } },
  };
  const guild = {
    id: "guild",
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
  count = 0;
  message.embeds = [{ footer: { text: "EVENT_GAME:v1:game1:id0" } }];
  assertEqual(
    (await reactionUsers(guild, g, d))?.size,
    100,
    "Legacy announcement still works"
  );
  message.embeds = [
    gameAnnouncement(g, { ...d, teamId: "id1" }, "guild").toJSON(),
  ];
  assertEqual(
    await reactionUsers(guild, g, d),
    null,
    "Wrong team announcement rejected"
  );
  guild.channels.fetch = async () => {
    throw new Error("Discord unavailable");
  };
  assertEqual(
    await reactionUsers(guild, g, d),
    null,
    "Unknown on retrieval failure"
  );
});
