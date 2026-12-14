import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  EventDraftService,
  eventDraftService,
  withdrawFromEventDraftLocked,
} from "../../src/logic/EventDraftService";
import { lockEvent } from "../../src/logic/EventTransaction";
import { Channels } from "../../src/Channels";
import { CommandHandler } from "../../src/commands/CommandHandler";
import TeamCommand from "../../src/commands/TeamCommand";
import { registerEventDraftMessageAdapter } from "../../src/commands/EventDraftCommands";
import {
  refreshEventDraft,
  recoverEventDraftDisplay,
} from "../../src/commands/EventDraftPresentation";
import { setEventPickingMessageAdapter } from "../../src/logic/EventPickingOwnership";
import {
  eventTeamService,
  EventTeamService,
} from "../../src/logic/EventTeamService";
import { eventTeamDiscordSync } from "../../src/logic/EventTeamDiscordSync";
import { eventService } from "../../src/logic/EventService";
import { GameRecoveryCoordinator } from "../../src/logic/ActiveGameRecovery";
import { createEventDraftDiscordFixture } from "../framework/eventDraftDiscordFixture";

// A serial, rollback-capable in-memory adapter exercises the actual domain
// service and foundation helpers. Real database races are tested separately.
function fixture() {
  const eventId = "event";
  const guildId = "guild";
  const channelId = "channel";
  let state: any = {
    event: {
      id: eventId,
      guildId,
      state: "OPEN",
      title: "Offline Cup",
      formRevision: 1,
      revision: 0,
      teamsConfirmedAt: null,
      questions: [],
    },
    owner: { guildId, currentEventId: eventId, revision: 0 },
    teams: ["a", "b"].map((id) => ({
      id,
      eventId,
      name: id,
      playingCapacity: null,
    })),
    roster: ["a", "b", "one", "two", "three"].map((id, i) => ({
      id,
      eventId,
      discordUserId: String(100 + i),
      minecraftUsername: id,
      minecraftUUID: (i + 1).toString(16).padStart(32, "0"),
      status: "CONFIRMED",
      answers: { private: "not projected" },
    })),
    memberships: [
      {
        id: "captain-a",
        eventId,
        signupId: "a",
        teamId: "a",
        kind: "PLAYING_CAPTAIN",
      },
      {
        id: "captain-b",
        eventId,
        signupId: "b",
        teamId: "b",
        kind: "NON_PLAYING_CAPTAIN",
      },
    ],
    draft: null,
    membershipCounter: 0,
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const matches = (row: any, where: any): boolean =>
    Object.entries(where ?? {}).every(([key, value]: [string, any]) => {
      if (key === "OR") return true; // only live fixture teams
      if (key === "NOT") return !matches(row, value);
      if (value && typeof value === "object") {
        if ("in" in value) return value.in.includes(row[key]);
        if ("not" in value) return row[key] !== value.not;
      }
      return row[key] === value;
    });
  const apply = (row: any, data: any) => {
    for (const [key, value] of Object.entries(data)) {
      row[key] =
        value && typeof value === "object" && "increment" in value
          ? row[key] + (value.increment as number)
          : copy(value);
    }
    return copy(row);
  };
  const select = (row: any, selection: any) =>
    selection
      ? Object.fromEntries(
          Object.keys(selection).map((key) => [key, copy(row[key])])
        )
      : copy(row);
  const updateMany = (rows: any[], where: any, data: any) => {
    const found = rows.filter((row) => matches(row, where));
    found.forEach((row) => apply(row, data));
    return { count: found.length };
  };
  const db: any = {
    $transaction: async (operation: any) => {
      const before = copy(state);
      try {
        return await operation(db);
      } catch (error) {
        state = before;
        throw error;
      }
    },
    standaloneEvent: {
      findFirst: async ({ where }: any) =>
        matches(state.event, where) ? copy(state.event) : null,
      updateMany: async ({ where, data }: any) =>
        updateMany([state.event], where, data),
      update: async ({ data }: any) => apply(state.event, data),
    },
    eventGuildState: {
      findUnique: async ({ where }: any) =>
        matches(state.owner, where) ? copy(state.owner) : null,
      updateMany: async ({ where, data }: any) =>
        updateMany([state.owner], where, data),
    },
    eventDraft: {
      findUnique: async ({ where }: any) =>
        state.draft && matches(state.draft, where) ? copy(state.draft) : null,
      upsert: async ({ create, update }: any) =>
        state.draft
          ? apply(state.draft, update)
          : copy((state.draft = { id: "draft", ...create })),
      update: async ({ data }: any) => apply(state.draft, data),
      updateMany: async ({ where, data }: any) =>
        updateMany(state.draft ? [state.draft] : [], where, data),
    },
    eventTeam: {
      findMany: async ({ where, select: selection, include }: any) =>
        state.teams
          .filter((t: any) => matches(t, where))
          .map((t: any) => ({
            ...select(t, selection),
            ...(include
              ? {
                  memberships: copy(
                    state.memberships.filter((m: any) => m.teamId === t.id)
                  ),
                }
              : {}),
          })),
      findFirst: async ({ where }: any) =>
        copy(state.teams.find((t: any) => matches(t, where)) ?? null),
      update: async ({ where, data }: any) =>
        apply(
          state.teams.find((t: any) => matches(t, where)),
          data
        ),
    },
    player: {
      findMany: async () =>
        state.roster.map((r: any) => ({
          discordSnowflake: r.discordUserId,
          primaryMinecraftAccount: r.minecraftUUID,
          latestIGN: r.currentName ?? r.minecraftUsername,
        })),
    },
    eventSignup: {
      findMany: async ({ where, select: selection }: any) =>
        state.roster
          .filter((r: any) => matches(r, where))
          .map((r: any) => select(r, selection)),
      findFirst: async ({ where }: any) =>
        copy(state.roster.find((r: any) => matches(r, where)) ?? null),
      count: async ({ where }: any) =>
        state.roster.filter((r: any) => matches(r, where)).length,
      updateMany: async ({ where, data }: any) =>
        updateMany(state.roster, where, data),
    },
    eventTeamMembership: {
      findMany: async ({ where, select: selection }: any) =>
        state.memberships
          .filter((m: any) => matches(m, where))
          .map((m: any) => select(m, selection)),
      findUnique: async ({ where }: any) =>
        copy(
          state.memberships.find((m: any) =>
            matches(m, where.eventId_signupId)
          ) ?? null
        ),
      count: async ({ where }: any) =>
        state.memberships.filter((m: any) => matches(m, where)).length,
      create: async ({ data }: any) => {
        const row = { id: String(++state.membershipCounter), ...data };
        state.memberships.push(row);
        return copy(row);
      },
      deleteMany: async ({ where }: any) => {
        const count = state.memberships.filter((m: any) =>
          matches(m, where)
        ).length;
        state.memberships = state.memberships.filter(
          (m: any) => !matches(m, where)
        );
        return { count };
      },
    },
  };
  const start = (service: EventDraftService) =>
    service.startDraft(
      {
        guildId,
        eventId,
        channelId,
        format: "SNAKE",
        orderedTeamIds: ["b", "a"],
        selectedQuestionIds: [],
      },
      async () => guildId
    );
  const control = (draft: { runId: string; revision: number }) => ({
    guildId,
    eventId,
    runId: draft.runId,
    expectedRevision: draft.revision,
  });
  const pick = (
    service: EventDraftService,
    draft: { runId: string; revision: number },
    captainDiscordId: string,
    identifier: string
  ) =>
    service.pick({
      ...control(draft),
      channelId,
      captainDiscordId,
      identifier,
    });
  const withdraw = (signupId: string) =>
    db.$transaction(async (tx: any) => {
      const event = await lockEvent(tx, guildId, eventId);
      await withdrawFromEventDraftLocked(tx, event, signupId);
      state.roster.find((r: any) => r.id === signupId).status = "WITHDRAWN";
    });
  return { db, start, pick, control, withdraw, state: () => state };
}

test("event draft service persists cancellation, recovery, withdrawal and confirmation offline", async () => {
  const f = fixture();
  const service = new EventDraftService(f.db);
  const started = await f.start(service);
  assertEqual(
    started.teams.map((t) => t.playingCapacity).join(","),
    "2,2",
    "Fixed capacities"
  );
  assertEqual(
    started.nextTurn?.captainDiscordId,
    "101",
    "Non-playing captain starts"
  );
  assert(!("answers" in started.eligiblePlayers[0]), "Private answers absent");
  const picked = await f.pick(service, started.draft, "101", "ONE");
  assertEqual(
    picked.picked?.draftRunId,
    started.draft.runId,
    "Persisted provenance"
  );
  const cancelled = await service.cancel(f.control(picked.draft));
  assertEqual(cancelled.draft.status, "CANCELLED", "Cancellation persisted");
  assertEqual(f.state().memberships.length, 2, "Cancellation keeps captains");
  const nextRun = await f.start(service);
  assert(nextRun.draft.runId !== started.draft.runId, "New run");
  const recoveredService = new EventDraftService(f.db);
  const recovered = await recoveredService.getActiveDraftByGuild("guild");
  assertEqual(
    recovered?.draft.runId,
    nextRun.draft.runId,
    "Recovered without in-memory session"
  );
  const one = await f.pick(recoveredService, nextRun.draft, "101", "one");
  let stale = false;
  try {
    await f.pick(recoveredService, nextRun.draft, "101", "two");
  } catch (error) {
    stale = (error as Error).message.includes("Stale");
  }
  assert(stale, "Old revision rejected");
  const two = await f.pick(recoveredService, one.draft, "100", "two");
  await f.withdraw("two");
  const remaining = await recoveredService.getDraft("guild", "event");
  if (!remaining) throw new Error("Draft must survive withdrawal.");
  assertEqual(remaining.draft.cursor, two.draft.cursor, "No rewind");
  assertEqual(remaining.draft.pickCount, 2, "Spent pick preserved");
  assertEqual(
    remaining.nextTurn?.captainDiscordId,
    "101",
    "Next scheduled captain"
  );
  assertEqual(
    remaining.eligiblePlayers.length,
    1,
    "Last player requires manual pick"
  );
  const final = await f.pick(recoveredService, remaining.draft, "101", "three");
  assertEqual(
    final.draft.status,
    "AWAITING_CONFIRMATION",
    "Awaiting organiser"
  );
  const confirmed = await recoveredService.confirmTeams(
    "guild",
    "event",
    f.control(final.draft)
  );
  assert(confirmed.event.teamsConfirmedAt, "Confirmation persisted");
  assertEqual(confirmed.draft?.status, "COMPLETED", "Run completed");
  assertEqual(
    await recoveredService.getActiveDraftByGuild("guild"),
    null,
    "Guild claim released"
  );
  assertEqual(
    f.state().event.state,
    "OPEN",
    "Confirmation does not finish event"
  );
});

test("production event command dispatch and captain message routing recover displays and confirm an actual offline draft", async () => {
  const f = fixture();
  const discord = createEventDraftDiscordFixture("guild");
  const state = f.state();
  state.event.questions = [
    { id: "q", label: "Availability", type: "SHORT_TEXT", required: false },
    {
      id: "private",
      label: "Private question",
      type: "SHORT_TEXT",
      required: false,
    },
  ];
  state.roster.forEach((r: any) => {
    r.acceptedFormRevision = 1;
    r.draftDisclosureVersion = r.id === "two" ? null : 1;
    r.answers = {
      q: r.id === "two" ? "legacy-answer" : "public-" + r.id,
      private: "NEVER_PUBLISH",
    };
    discord.addMember(r.discordUserId);
  });
  const service = new EventDraftService(f.db);
  const teamService = new EventTeamService(f.db);
  const saved = {
    channel: Channels.teamPicking,
    team: TeamCommand.instance,
    get: eventService.get,
    roster: eventService.roster,
    list: eventTeamService.list,
    preflight: eventTeamDiscordSync.preflight,
    sync: eventTeamDiscordSync.sync,
    ensure: eventTeamDiscordSync.ensureDraftRoles,
  };
  const draftMethods = [
    "startDraft",
    "getDraft",
    "getDraftDisplay",
    "getActiveDraftByGuild",
    "recordDisplayMessages",
    "pick",
    "confirmTeams",
    "cancel",
  ] as const;
  const original = Object.fromEntries(
    draftMethods.map((key) => [key, eventDraftService[key]])
  );
  let draftRoleSync = 0,
    confirms = 0;
  const syncResult = {
    complete: true,
    databaseConfirmed: null,
    teams: [],
    pendingMemberships: 0,
    failures: [],
    uncertainOperations: [],
  };
  try {
    GameRecoveryCoordinator.resetForTests();
    Channels.teamPicking = discord.channel;
    const handler = new CommandHandler();
    handler.loadCommands();
    registerEventDraftMessageAdapter();
    for (const key of draftMethods)
      Object.assign(eventDraftService, { [key]: service[key].bind(service) });
    eventService.get = async (guild, id) => {
      if (guild !== "guild" || (id && id !== "event"))
        throw new Error("Event not found in this server.");
      return structuredClone(f.state().event);
    };
    eventService.roster = async () => structuredClone(f.state().roster);
    eventTeamService.list = teamService.list.bind(teamService);
    eventTeamDiscordSync.preflight = async () => ({
      ok: true,
      requiredRoles: 2,
      requiredChannels: 4,
      failures: [],
    });
    eventTeamDiscordSync.ensureDraftRoles = async () => {
      draftRoleSync++;
      return syncResult;
    };
    eventTeamDiscordSync.sync = async () => {
      confirms++;
      return syncResult;
    };

    const choices = await discord.autocomplete(handler, "captain", "team", "b");
    assertEqual(
      choices[0].payload[0].value,
      "b",
      "Actual autocomplete dispatch uses stable IDs"
    );
    const rosterChoices = await discord.autocomplete(
      handler,
      "captain",
      "participant",
      "one"
    );
    assertEqual(
      rosterChoices[0].payload[0].value,
      "one",
      "Participant autocomplete is scoped"
    );
    const forbidden = await discord.autocomplete(
      handler,
      "captain",
      "participant",
      "one",
      {},
      "102"
    );
    assertEqual(forbidden[0].payload.length, 0, "No unauthorised autocomplete");
    const startOptions = {
      format: "SNAKE",
      order: "b|a",
      questions: "1",
      publish: true,
    };
    await discord.slash(handler, "draft", "start", startOptions, "102");
    assert(!f.state().draft, "Unauthorised command did not mutate draft");
    await discord.slash(handler, "draft", "start", {
      ...startOptions,
      publish: false,
    });
    assert(
      !f.state().draft,
      "Publication requires explicit organiser acknowledgement"
    );
    await discord.slash(handler, "draft", "start", {
      ...startOptions,
      order: "a|a",
    });
    assert(!f.state().draft, "Duplicate order rejected");
    const normalPreflight = eventTeamDiscordSync.preflight;
    eventTeamDiscordSync.preflight = async (...args) => {
      f.state().event.revision++;
      return normalPreflight(...args);
    };
    await discord.slash(handler, "draft", "start", startOptions);
    assert(
      !f.state().draft,
      "Concurrent event change during preflight rejects stale setup"
    );
    eventTeamDiscordSync.preflight = normalPreflight;
    let lost = true;
    discord.setSendAfter(async () => {
      if (lost) {
        lost = false;
        throw new Error("Lost Discord response");
      }
    });
    const start = await discord.slash(handler, "draft", "start", startOptions);
    assert(
      discord.publicResult(start),
      "Start result public despite display failure"
    );
    assertEqual(draftRoleSync, 1, "Draft start invokes role provisioning");
    assertEqual(
      f.state().draft.orderedTeamIds.join(","),
      "b,a",
      "Manual order persisted"
    );
    assertEqual(
      f.state().draft.selectedQuestionIds.join(","),
      "q",
      "Stable selected question persisted"
    );
    assertEqual(
      discord.messages.size,
      1,
      "Ambiguous send really created one display"
    );
    discord.setSendAfter();
    await discord.slash(handler, "draft", "status");
    assertEqual(
      discord.messages.size,
      2,
      "Recovery reuses lost response and publishes both displays"
    );
    const initialIds = [...f.state().draft.displayMessageIds];
    // Existing live drafts may still have the old plain-text boards.
    for (const id of initialIds) {
      const board = discord.messages.get(id);
      board.content = board.embeds[0].footer.text + "\nLegacy board\nPage 1/1";
      board.embeds = [];
    }
    await recoverEventDraftDisplay(discord.client, "guild");
    assertEqual(
      f.state().draft.displayMessageIds.join(","),
      initialIds.join(","),
      "Startup recovery does not duplicate displays"
    );
    const pool = discord.messages.get(initialIds[1]).embeds[0].description;
    assert(
      pool.includes("public-one") &&
        !pool.includes("legacy-answer") &&
        !pool.includes("NEVER_PUBLISH"),
      "Public pool displays only consented selected answers"
    );
    discord.messages.delete(initialIds[1]);
    await discord.slash(handler, "draft", "status");
    assertEqual(discord.messages.size, 2, "Deleted display recreated");
    assert(
      f.state().draft.displayMessageIds[1] !== initialIds[1],
      "New message ID persisted"
    );
    assert(
      !handler.teamCommand.teamPickingSession,
      "No normal draft session required"
    );

    await handler.teamCommand.routeEventPickingMessage(
      discord.message("100", "one") as any
    );
    await handler.teamCommand.routeEventPickingMessage(
      discord.message("101", "one", { system: true }) as any
    );
    await handler.teamCommand.routeEventPickingMessage(
      discord.message("101", "one", { author: { id: "101", bot: true } }) as any
    );
    await handler.teamCommand.routeEventPickingMessage(
      discord.message("101", "missing") as any
    );
    assertEqual(
      f.state().draft.pickCount,
      0,
      "Wrong captain, bot, system and invalid picks do not mutate"
    );
    let enterFetch!: () => void;
    let releaseFetch!: () => void;
    let commitPick!: () => void;
    const fetching = new Promise<void>((r) => {
      enterFetch = r;
    });
    const held = new Promise<void>((r) => {
      releaseFetch = r;
    });
    const committed = new Promise<void>((r) => {
      commitPick = r;
    });
    discord.setBeforeFetch(async () => {
      discord.setBeforeFetch();
      enterFetch();
      await held;
    });
    const staleRefresh = refreshEventDraft(
      discord.client,
      "guild",
      "event"
    ).then(
      () => false,
      () => true
    );
    await fetching;
    eventDraftService.pick = async (input) => {
      const result = await service.pick(input);
      commitPick();
      return result;
    };
    const pickWork = handler.teamCommand.routeEventPickingMessage(
      discord.message("101", "ONE") as any
    );
    await committed;
    releaseFetch();
    assert(
      await staleRefresh,
      "Stale display refresh cannot publish across a committed pick"
    );
    await pickWork;
    eventDraftService.pick = service.pick.bind(service);
    assertEqual(f.state().draft.pickCount, 1, "Real adapter persists IGN pick");
    assert(
      !discord.messages
        .get(f.state().draft.displayMessageIds[1])
        .embeds[0].description.includes("public-one"),
      "Picked player removed"
    );
    // Simulate restart: a fresh roster queue rehydrates the persisted channel.
    const restarted = new CommandHandler();
    restarted.loadCommands();
    registerEventDraftMessageAdapter();
    await recoverEventDraftDisplay(discord.client, "guild");
    await restarted.teamCommand.routeEventPickingMessage(
      discord.message("100", "<@103>") as any
    );
    assertEqual(f.state().draft.pickCount, 2, "Mention pick after restart");
    assertEqual(
      f.state().draft.status,
      "ACTIVE",
      "Last player is not automatically picked"
    );
    await restarted.teamCommand.routeEventPickingMessage(
      discord.message("101", "three") as any
    );
    assertEqual(
      f.state().draft.status,
      "AWAITING_CONFIRMATION",
      "Manual final pick reaches confirmation"
    );
    const id = f.state().draft.displayMessageIds[0];
    const button = discord.messages
      .get(id)
      .components.flatMap((r: any) => r.components)
      .find((c: any) => c.label.includes("confirm")).customId;
    await discord.click(restarted, button, id, "102");
    assert(
      !f.state().event.teamsConfirmedAt,
      "Unauthorised confirmation rejected"
    );
    await discord.click(
      restarted,
      button.replace(/:\d+:confirm$/, ":0:confirm"),
      id
    );
    await discord.click(restarted, button, "forged-message");
    assert(
      !f.state().event.teamsConfirmedAt,
      "Stale and foreign message controls rejected"
    );
    const confirmed = await discord.click(restarted, button, id);
    assert(
      discord.publicResult(confirmed),
      "Organiser confirmation result public"
    );
    assert(
      f.state().event.teamsConfirmedAt &&
        f.state().draft.status === "COMPLETED",
      "Actual domain confirmation committed"
    );
    assertEqual(confirms, 1, "Confirmation requests immediate reconciliation");
    assertEqual(
      await service.getActiveDraftByGuild("guild"),
      null,
      "Ownership released"
    );
    assertEqual(
      discord.messages.get(id).components.length,
      0,
      "Terminal controls removed"
    );
    assert(
      !JSON.stringify(discord.payloads).includes("NEVER_PUBLISH"),
      "No private answer in any payload"
    );
    await refreshEventDraft(discord.client, "guild", "event");
    assertEqual(
      discord.messages.size,
      2,
      "Historical status does not recreate resources"
    );
  } finally {
    Object.assign(eventDraftService, original);
    eventService.get = saved.get;
    eventService.roster = saved.roster;
    eventTeamService.list = saved.list;
    eventTeamDiscordSync.preflight = saved.preflight;
    eventTeamDiscordSync.sync = saved.sync;
    eventTeamDiscordSync.ensureDraftRoles = saved.ensure;
    Channels.teamPicking = saved.channel;
    TeamCommand.instance = saved.team;
    setEventPickingMessageAdapter();
    GameRecoveryCoordinator.resetForTests();
    discord.restore();
  }
});
