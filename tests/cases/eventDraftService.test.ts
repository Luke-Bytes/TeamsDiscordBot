import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  EventDraftService,
  eventDraftService,
} from "../../src/logic/EventDraftService";
import { Channels } from "../../src/Channels";
import { CommandHandler } from "../../src/commands/CommandHandler";
import TeamCommand from "../../src/commands/TeamCommand";
import { registerEventDraftMessageAdapter } from "../../src/commands/EventDraftCommands";
import {
  refreshEventDraft,
  recoverEventDraftDisplay,
} from "../../src/commands/EventDraftPresentation";
import {
  normalPickingBlockReason,
  setEventPickingMessageAdapter,
} from "../../src/logic/EventPickingOwnership";
import { ConfigManager } from "../../src/ConfigManager";
import { prismaClient } from "../../src/database/prismaClient";
import { ChannelType } from "discord.js";
import {
  EventGameService,
  eventGameService,
} from "../../src/logic/EventGameService";
import {
  eventTeamService,
  EventTeamService,
} from "../../src/logic/EventTeamService";
import {
  EventTeamDiscordSync,
  eventTeamDiscordSync,
} from "../../src/logic/EventTeamDiscordSync";
import { EventService, eventService } from "../../src/logic/EventService";
import {
  EventTeamBulkService,
  eventTeamBulkService,
} from "../../src/logic/EventTeamBulkService";
import { GameRecoveryCoordinator } from "../../src/logic/ActiveGameRecovery";
import { EventRequestError } from "../../src/logic/EventRequestError";
import { moveGameVoice } from "../../src/logic/EventGameVoice";
import { syncEventGameRooms } from "../../src/logic/EventGameRooms";
import {
  createEventDraftDiscordFixture,
  createEventDraftPersistenceFixture as fixture,
} from "../framework/eventDraftDiscordFixture";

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

test("organiser commands, team assignment, draft recovery, confirmation and voice transfers share authoritative offline event state", async () => {
  const f = fixture();
  const discord = createEventDraftDiscordFixture("guild");
  const roster = f.state().roster;
  f.state().event = null;
  f.state().owner.currentEventId = null;
  f.state().teams = [];
  f.state().memberships = [];
  f.state().roster = [];
  const registrationService = new EventService(f.db);
  const bulkService = new EventTeamBulkService(f.db);
  const resourceService = new EventTeamDiscordSync(f.db, discord.create);
  const gameService = new EventGameService(f.db);
  const service = new EventDraftService(f.db);
  const teamService = new EventTeamService(f.db);
  const saved = {
    channel: Channels.teamPicking,
    pickingVoice: ConfigManager.getConfig().channels.teamPickingVC,
    signupChannel: ConfigManager.getConfig().channels.eventSignUps,
    open: eventService.open,
    reconcile: eventService.reconcile,
    dbSignup: prismaClient.eventSignup,
    dbGuild: prismaClient.eventGuildState,
    dbEvent: prismaClient.standaloneEvent,
    games: eventGameService.list,
    team: TeamCommand.instance,
    get: eventService.get,
    roster: eventService.roster,
    eventList: eventService.list,
    createEvent: eventService.create,
    editEvent: eventService.update,
    questions: eventService.setQuestions,
    close: eventService.close,
    promote: eventService.promoteReserve,
    list: eventTeamService.list,
    createTeam: eventTeamService.create,
    captain: eventTeamService.setCaptain,
    transfer: eventTeamService.transfer,
    remove: eventTeamService.remove,
    bulkPreview: eventTeamBulkService.preview,
    bulkConfirm: eventTeamBulkService.confirm,
    bulkAssign: eventTeamBulkService.assign,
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

  try {
    GameRecoveryCoordinator.resetForTests();
    Channels.teamPicking = discord.channel;
    const handler = new CommandHandler();
    handler.loadCommands();
    registerEventDraftMessageAdapter();
    for (const key of draftMethods)
      Object.assign(eventDraftService, { [key]: service[key].bind(service) });
    // Route direct persistence calls in participant role reconciliation to the same fixture.
    Object.assign(prismaClient, {
      eventSignup: f.db.eventSignup,
      eventGuildState: f.db.eventGuildState,
      standaloneEvent: f.db.standaloneEvent,
    });
    eventService.open = registrationService.open.bind(registrationService);
    eventService.reconcile =
      registrationService.reconcile.bind(registrationService);
    eventService.get = registrationService.get.bind(registrationService);
    eventService.roster = registrationService.roster.bind(registrationService);
    eventService.list = registrationService.list.bind(registrationService);
    eventService.create = registrationService.create.bind(registrationService);
    eventService.update = registrationService.update.bind(registrationService);
    eventService.setQuestions =
      registrationService.setQuestions.bind(registrationService);
    eventService.close = registrationService.close.bind(registrationService);
    eventService.promoteReserve =
      registrationService.promoteReserve.bind(registrationService);
    eventTeamService.list = teamService.list.bind(teamService);
    eventTeamService.create = teamService.create.bind(teamService);
    eventTeamService.setCaptain = teamService.setCaptain.bind(teamService);
    eventTeamService.transfer = teamService.transfer.bind(teamService);
    eventTeamService.remove = teamService.remove.bind(teamService);
    eventTeamBulkService.preview = bulkService.preview.bind(bulkService);
    eventTeamBulkService.confirm = bulkService.confirm.bind(bulkService);
    eventTeamBulkService.assign = bulkService.assign.bind(bulkService);
    eventGameService.list = gameService.list.bind(gameService);
    eventTeamDiscordSync.preflight =
      resourceService.preflight.bind(resourceService);
    eventTeamDiscordSync.ensureDraftRoles = async (...args) => {
      draftRoleSync++;
      return resourceService.ensureDraftRoles(...args);
    };
    eventTeamDiscordSync.sync = async (...args) => {
      confirms++;
      return resourceService.sync(...args);
    };

    const manage = await discord.slash(handler, null, "manage");
    assert(
      manage.some((c: any) => c.method === "defer" && c.payload.flags === 64),
      "Event management is private"
    );
    await discord.slash(handler, null, "create", {
      title: "Offline Cup",
      description: "Original description",
      terms: "Fair play",
      capacity: 4,
    });
    assertEqual(
      f.state().event.state,
      "DRAFT",
      "Actual create persisted a draft"
    );
    await discord.slash(handler, null, "edit", {
      event: "event",
      description: "Revised description",
    });
    assertEqual(
      f.state().event.description,
      "Revised description",
      "Metadata edit saved"
    );
    await discord.slash(handler, "question", "add", {
      event: "event",
      label: "Availability",
      type: "SHORT_TEXT",
      required: false,
    });
    await discord.slash(handler, "question", "add", {
      event: "event",
      label: "Private question",
      type: "SHORT_TEXT",
      required: false,
    });
    const [question, privateQuestion] = f.state().event.questions;
    await discord.slash(handler, "question", "edit", {
      event: "event",
      number: 1,
      label: "Availability (UTC)",
    });
    assertEqual(
      f.state().event.questions[0].id,
      question.id,
      "Question edit retains identity"
    );
    assertEqual(
      f.state().event.questions[0].label,
      "Availability (UTC)",
      "Question edit persisted"
    );
    assertEqual(
      f.state().event.formRevision,
      4,
      "Each question mutation advances form revision"
    );
    assertEqual(
      f.state().event.revision,
      4,
      "Metadata and questions advance event revision"
    );
    const signupChannel = discord.addChannel(
      "signup-channel",
      ChannelType.GuildText,
      null
    );
    signupChannel.isTextBased = () => true;
    const participantRole = discord.addRole("participant-role");
    participantRole.editable = true;
    ConfigManager.getConfig().channels.eventSignUps = signupChannel.id;
    ConfigManager.getConfig().roles.eventParticipantRole = participantRole.id;
    await discord.slash(handler, null, "open", { event: "event" });
    assertEqual(
      f.state().owner.currentEventId,
      "event",
      "Opening persists current pointer"
    );
    assertEqual(f.state().event.state, "OPEN", "Registration is open");
    // Seed already accepted applications; the participant journey tests admission separately.
    f.state().roster = roster;
    roster.forEach((r: any, index: number) => {
      r.acceptedFormRevision = f.state().event.formRevision;
      r.draftDisclosureVersion = r.id === "two" ? null : 1;
      r.answers = {
        [question.id]: r.id === "two" ? "legacy-answer" : "public-" + r.id,
        [privateQuestion.id]: "NEVER_PUBLISH",
      };
      r.queuedAt = new Date(index);
      r.updatedAt = new Date(index);
      r.roleSyncPending = true;
      r.roleSyncToken = `admission-${r.id}`;
      if (r.id === "three") r.status = "RESERVE";
      discord.addMember(r.discordUserId);
    });
    const reserveView = await discord.slash(handler, null, "reserves");
    assert(
      JSON.stringify(reserveView).includes("three"),
      "Reserve view includes the queued applicant"
    );
    const queuedAt = f.state().roster[4].queuedAt.getTime();
    const confirmedView = await discord.slash(handler, null, "roster");
    assert(
      JSON.stringify(confirmedView).includes("one"),
      "Roster view contains confirmed applicants"
    );
    await discord.slash(handler, null, "promote", { player: "104" });
    assertEqual(f.state().roster[4].status, "CONFIRMED", "Reserve promoted");
    assertEqual(
      f.state().roster[4].queuedAt.getTime(),
      queuedAt,
      "Promotion preserves queue history"
    );
    assertEqual(
      f.state().event.capacity,
      5,
      "Full finite capacity expanded atomically"
    );
    assert(
      discord.memberMap.get("104").roles.cache.has(participantRole.id),
      "Promotion reconciles participant role"
    );
    assert(
      f.state().roster.every((r: any) => r.roleSyncPending === false),
      "Role reconciliation acknowledges each exact pending application"
    );
    await discord.slash(handler, null, "close");
    assertEqual(
      f.state().event.state,
      "CLOSED",
      "Registration closed through command"
    );
    for (const name of ["a", "b"])
      await discord.slash(handler, "team", "create", { name });
    assertEqual(
      f.state().teams.length,
      2,
      "Both teams created by production handler"
    );
    await discord.slash(handler, "team", "captain", {
      team: "a",
      participant: "a",
      playing: true,
    });
    await discord.slash(handler, "team", "captain", {
      team: "b",
      participant: "b",
      playing: false,
    });
    assertEqual(
      f.state().memberships.length,
      2,
      "Two captain memberships persisted"
    );
    await discord.slash(handler, "team", "assign", {
      team: "a",
      participant: "one",
    });
    await discord.slash(handler, "team", "transfer", {
      team: "b",
      participant: "one",
    });
    assertEqual(
      f.state().memberships.find((m: any) => m.signupId === "one")?.teamId,
      "b",
      "Manual transfer persists exact target"
    );
    const reviewBulk = async () => {
      const preview = await discord.slash(handler, "team", "bulk-assign", {
        team: "a",
        players: "one two",
        transfer: true,
      });
      const button = preview.find(
        (c: any) => c.method === "edit" && c.payload.components?.length
      )?.payload.components[0].components[0].data.custom_id;
      assert(button, "Bulk preview provides a confirmation");
      return button;
    };
    const beforeBulk = JSON.stringify(f.state().memberships);
    const staleBulk = await reviewBulk();
    await discord.slash(handler, null, "edit", {
      event: "event",
      description: "Changed after bulk review",
    });
    await discord.click(handler, staleBulk, "bulk-preview");
    assertEqual(
      JSON.stringify(f.state().memberships),
      beforeBulk,
      "Changed event revision invalidates bulk confirmation even if the roster plan is unchanged"
    );
    const revokedBulk = await reviewBulk();
    const organiserRole = ConfigManager.getConfig().roles.organiserRole;
    const role = discord.organiser.roles.cache.get(organiserRole);
    discord.organiser.roles.cache.delete(organiserRole);
    await discord.click(handler, revokedBulk, "bulk-preview");
    discord.organiser.roles.cache.set(organiserRole, role);
    assertEqual(
      JSON.stringify(f.state().memberships),
      beforeBulk,
      "Revoked organiser cannot confirm bulk plan"
    );
    const diagnosticBulk = await reviewBulk();
    const originalTransaction = f.db.$transaction;
    try {
      f.db.$transaction = async () => {
        throw new Error("SYNTHETIC_PRIVATE_BULK_DIAGNOSTIC");
      };
      const failure = await discord.click(
        handler,
        diagnosticBulk,
        "bulk-preview"
      );
      assert(
        !JSON.stringify(failure).includes("SYNTHETIC_PRIVATE_BULK_DIAGNOSTIC"),
        "Unexpected persistence diagnostic is not disclosed"
      );
      assertEqual(
        JSON.stringify(f.state().memberships),
        beforeBulk,
        "Failed persistence leaves memberships unchanged"
      );
    } finally {
      f.db.$transaction = originalTransaction;
    }
    const bulkButton = await reviewBulk();
    await discord.click(handler, bulkButton, "bulk-preview", undefined, {
      channelId: "wrong-channel",
    });
    assertEqual(
      JSON.stringify(f.state().memberships),
      beforeBulk,
      "Wrong-channel confirmation cannot mutate"
    );
    await discord.click(handler, bulkButton, "bulk-preview", "102");
    assertEqual(
      JSON.stringify(f.state().memberships),
      beforeBulk,
      "Foreign bulk confirmation cannot mutate"
    );
    const completedBulk = await discord.click(
      handler,
      bulkButton,
      "bulk-preview",
      undefined,
      { failEdit: true }
    );
    assert(
      completedBulk.some(
        (c: any) =>
          c.method === "follow" &&
          c.payload.flags === 64 &&
          c.payload.content.includes("saved")
      ),
      "Committed bulk assignment has private saved-state recovery"
    );
    assertEqual(
      f.state().memberships.filter((m: any) => m.teamId === "a").length,
      3,
      "Bulk confirm moves and assigns exactly two players"
    );
    const afterBulk = JSON.stringify(f.state().memberships);
    await discord.click(handler, bulkButton, "bulk-preview");
    assertEqual(
      JSON.stringify(f.state().memberships),
      afterBulk,
      "Replayed bulk confirmation cannot mutate"
    );
    // Draft setup requires captains only. Explicitly release the manually assigned players.
    for (const participant of ["one", "two"])
      await discord.slash(handler, "team", "remove", { participant });
    assertEqual(
      f.state().memberships.length,
      2,
      "Only captains remain for draft setup"
    );
    confirms = 0;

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
    assert(
      f
        .state()
        .teams.every(
          (t: any) =>
            t.discordRoleId &&
            !t.discordVoiceChannelId &&
            !t.discordTextChannelId
        ),
      "Draft provisioning saves only roles"
    );
    assertEqual(
      f.state().owner.activeDraftEventId,
      "event",
      "Draft owns exact event"
    );
    assertEqual(
      f.state().owner.activeDraftRunId,
      f.state().draft.runId,
      "Draft owns exact run"
    );
    assertEqual(
      f.state().owner.activeDraftChannelId,
      discord.channel.id,
      "Draft owns exact channel"
    );
    assert(
      (await normalPickingBlockReason("guild"))?.includes(
        "owns the team-picking channel"
      ),
      "Normal picking blocked by verified persisted draft"
    );
    const draftMemberships = JSON.stringify(f.state().memberships);
    await discord.slash(handler, "team", "assign", {
      team: "a",
      participant: "one",
    });
    assertEqual(
      JSON.stringify(f.state().memberships),
      draftMemberships,
      "Manual assignment cannot bypass draft ownership"
    );
    await handler.teamCommand.routeEventPickingMessage(
      discord.message("101", "one", { channelId: "wrong-channel" }) as any
    );
    assertEqual(
      f.state().draft.pickCount,
      0,
      "Wrong channel cannot consume pick"
    );
    assertEqual(
      f.state().draft.orderedTeamIds.join(","),
      "b,a",
      "Manual order persisted"
    );
    assertEqual(
      f.state().draft.selectedQuestionIds.join(","),
      question.id,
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
    const finalMemberships = f.state().memberships;
    assertEqual(
      new Set(finalMemberships.map((m: any) => m.signupId)).size,
      5,
      "Each confirmed applicant has exactly one membership"
    );
    for (const team of f.state().teams) {
      assert(
        team.discordRoleId &&
          team.discordTextChannelId &&
          team.discordVoiceChannelId,
        "Confirmed team has all three resource checkpoints"
      );
      for (const membership of finalMemberships.filter(
        (m: any) => m.teamId === team.id
      )) {
        const applicant = f
          .state()
          .roster.find((r: any) => r.id === membership.signupId);
        assert(
          discord.memberMap
            .get(applicant.discordUserId)
            .roles.cache.has(team.discordRoleId),
          "Saved team role actually assigned"
        );
      }
    }
    const picking = discord.addChannel(
      "picking-voice",
      ChannelType.GuildVoice,
      null
    );
    ConfigManager.getConfig().channels.teamPickingVC = picking.id;
    discord.guild.available = true;
    discord.guild.client = {
      isReady: () => true,
      options: { intents: { has: () => true } },
    };
    discord.guild.voiceStates = { cache: new Map() };
    const moves: string[] = [];
    const rejected: string[] = [];
    const originalState = JSON.stringify(f.state());
    for (const applicant of f.state().roster) {
      const member = discord.memberMap.get(applicant.discordUserId);
      const voice = { channelId: picking.id, member };
      member.voice = {
        setChannel: async (destination: any) => {
          if (moves.length === 0) {
            // Enter actual production APIs while Discord delivery is outstanding.
            const match = { eventId: "event", number: 1 } as any;
            const attempts = {
              matchMove: () =>
                moveGameVoice(
                  discord.guild,
                  match,
                  discord.organiser.id,
                  "back"
                ),
              roomCleanup: () =>
                syncEventGameRooms(
                  discord.guild,
                  match,
                  discord.organiser.id,
                  true
                ),
              matchResult: () =>
                gameService.result("guild", "event", 1, discord.organiser.id, {
                  outcome: "CANCELLED",
                }),
              finish: () => registrationService.finish("guild", "event"),
              transfer: () =>
                teamService.transfer("guild", "event", "one", "a"),
              bulk: () =>
                bulkService.assign({
                  guildId: "guild",
                  eventId: "event",
                  teamId: "b",
                  players: "one",
                }),
            };
            for (const [name, attempt] of Object.entries(attempts)) {
              try {
                await attempt();
              } catch (error) {
                if (
                  error instanceof EventRequestError &&
                  error.message.includes("operation")
                )
                  rejected.push(name);
              }
            }
          }
          moves.push(`${member.id}:${destination.id}`);
          voice.channelId = destination.id;
        },
      };
      discord.guild.voiceStates.cache.set(member.id, voice);
    }
    await discord.slash(restarted, "vc", "start");
    assertEqual(
      rejected.sort().join(","),
      "bulk,finish,matchMove,matchResult,roomCleanup,transfer",
      "Conflicting operation APIs reject during in-flight Discord move"
    );
    assertEqual(
      JSON.stringify(f.state()),
      originalState,
      "Competing mutations leave authoritative event records unchanged"
    );
    assertEqual(
      moves.length,
      5,
      "Event voice start attempts each confirmed team member"
    );
    for (const membership of finalMemberships) {
      const applicant = f
        .state()
        .roster.find((r: any) => r.id === membership.signupId);
      const team = f.state().teams.find((t: any) => t.id === membership.teamId);
      assertEqual(
        discord.guild.voiceStates.cache.get(applicant.discordUserId).channelId,
        team.discordVoiceChannelId,
        "Move reaches exact team room"
      );
    }
    await discord.slash(restarted, "vc", "end");
    assertEqual(
      moves.length,
      10,
      "Return moves each confirmed team member once"
    );
    assert(
      [...discord.guild.voiceStates.cache.values()].every(
        (v: any) => v.channelId === picking.id
      ),
      "Return reaches configured picking room"
    );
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
    eventService.list = saved.eventList;
    eventService.create = saved.createEvent;
    eventService.update = saved.editEvent;
    eventService.setQuestions = saved.questions;
    eventService.close = saved.close;
    eventService.promoteReserve = saved.promote;
    eventTeamService.list = saved.list;
    eventTeamService.create = saved.createTeam;
    eventTeamService.setCaptain = saved.captain;
    eventTeamService.transfer = saved.transfer;
    eventTeamService.remove = saved.remove;
    eventTeamBulkService.preview = saved.bulkPreview;
    eventTeamBulkService.confirm = saved.bulkConfirm;
    eventTeamBulkService.assign = saved.bulkAssign;
    eventTeamDiscordSync.preflight = saved.preflight;
    eventTeamDiscordSync.sync = saved.sync;
    eventTeamDiscordSync.ensureDraftRoles = saved.ensure;
    Channels.teamPicking = saved.channel;
    ConfigManager.getConfig().channels.teamPickingVC = saved.pickingVoice;
    ConfigManager.getConfig().channels.eventSignUps = saved.signupChannel;
    Object.assign(prismaClient, {
      eventSignup: saved.dbSignup,
      eventGuildState: saved.dbGuild,
      standaloneEvent: saved.dbEvent,
    });
    eventService.open = saved.open;
    eventService.reconcile = saved.reconcile;
    eventGameService.list = saved.games;
    TeamCommand.instance = saved.team;
    setEventPickingMessageAdapter();
    GameRecoveryCoordinator.resetForTests();
    discord.restore();
  }
});
