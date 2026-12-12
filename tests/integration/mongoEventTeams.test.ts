import {
  db,
  eventTeamTest as test,
  check,
  equal,
  player,
  rejects,
} from "./mongoFixtures";
import { eventService } from "../../src/logic/EventService";
import { eventTeamService as teams } from "../../src/logic/EventTeamService";

test("standalone team constraints concurrent assignments and historical membership", async () => {
  const guild = "event-teams-integration";
  const players = await Promise.all(
    [2601, 2602, 2603, 2604].map((n) => player(n))
  );
  const event = await eventService.create(guild, players[0].discordSnowflake, {
    title: "Team Cup",
    description: "Synthetic teams",
    terms: "Agree",
    capacity: 3,
  });
  await eventService.open(guild, event.id);
  const application = {
    answers: {},
    formRevision: event.formRevision,
    acceptedTerms: true,
  };
  const rows = [];
  for (const p of players)
    rows.push(
      await eventService.signup(
        guild,
        event.id,
        p.discordSnowflake,
        application
      )
    );
  const [a, b, captain, reserve] = rows;

  const first = await teams.create(guild, event.id, {
    name: " Alpha ",
    playingCapacity: 1,
  });
  const second = await teams.create(guild, event.id, { name: "Beta" });
  const empty = await teams.create(guild, event.id, { name: "Empty" });
  await rejects(
    teams.create(guild, event.id, { name: "ALPHA" }),
    /already exists/
  );
  await rejects(
    teams.create(guild, event.id, { name: "Invalid", playingCapacity: 0 }),
    /positive/
  );
  await rejects(teams.assign("wrong-guild", event.id, first.id, a.id));
  await rejects(
    teams.assign(guild, event.id, first.id, reserve.id),
    /confirmed/
  );
  await db.eventTeam.update({
    where: { id: empty.id },
    data: {
      discordRoleId: "old-role",
      discordTextChannelId: "old-text",
      discordVoiceChannelId: "old-voice",
      resourceOperation: { token: "old-operation", kind: "CLEANUP" },
    },
  });
  await teams.delete(guild, event.id, empty.id);
  const reused = await teams.create(guild, event.id, { name: " EMPTY " });
  check(reused.id !== empty.id, "Reused name has a distinct resource owner");
  const tombstone = await db.eventTeam.findUniqueOrThrow({
    where: { id: empty.id },
  });
  equal(tombstone.name, "Empty", "Tombstone keeps its display name");
  equal(tombstone.discordRoleId, "old-role", "Tombstone keeps its role");
  equal(
    tombstone.discordTextChannelId,
    "old-text",
    "Tombstone keeps text channel"
  );
  equal(
    tombstone.discordVoiceChannelId,
    "old-voice",
    "Tombstone keeps voice channel"
  );
  check(tombstone.resourceOperation, "Tombstone keeps operation checkpoint");
  await teams.delete(guild, event.id, reused.id);
  await rejects(eventService.finish(guild, event.id), /Confirm/);
  check(
    !(await teams.list(guild, event.id)).some((t) => t.id === empty.id),
    "Tombstones omitted"
  );
  await rejects(teams.assign(guild, event.id, empty.id, a.id), /not found/);

  await teams.assign(
    guild,
    event.id,
    first.id,
    captain.id,
    "NON_PLAYING_CAPTAIN"
  );
  await rejects(
    teams.assign(guild, event.id, first.id, a.id, "PLAYING_CAPTAIN"),
    /captain/
  );
  await rejects(teams.confirm(guild, event.id), /playing member/);
  const results = await Promise.allSettled([
    teams.assign(guild, event.id, first.id, a.id),
    teams.assign(guild, event.id, first.id, b.id),
  ]);
  equal(
    results.filter((r) => r.status === "fulfilled").length,
    1,
    "Only one playing slot"
  );
  const assigned = (
    await db.eventTeamMembership.findFirstOrThrow({
      where: { teamId: first.id, kind: "PLAYER" },
    })
  ).signupId;
  const unassigned = assigned === a.id ? b.id : a.id;
  await rejects(
    teams.assign(guild, event.id, second.id, assigned),
    /already belongs/
  );
  await teams.assign(guild, event.id, second.id, unassigned);
  await rejects(teams.confirm(guild, event.id), /captain/);
  await teams.setCaptain(guild, event.id, second.id, unassigned);
  await rejects(
    teams.setCaptain(guild, event.id, first.id, unassigned),
    /another team/
  );
  await rejects(
    teams.setCaptain(guild, event.id, first.id, reserve.id),
    /confirmed/
  );
  equal(
    (
      await db.eventTeamMembership.findUniqueOrThrow({
        where: {
          eventId_signupId: { eventId: event.id, signupId: captain.id },
        },
      })
    ).kind,
    "NON_PLAYING_CAPTAIN",
    "Failed captain replacement rolls back"
  );
  await rejects(teams.delete(guild, event.id, first.id), /members/);
  await rejects(
    teams.update(guild, event.id, second.id, { name: "alpha" }),
    /already exists/
  );

  await db.eventDraft.create({
    data: { eventId: event.id, runId: "integration-run", status: "ACTIVE" },
  });
  for (const status of [
    "ACTIVE",
    "AWAITING_CONFIRMATION",
    "INVALIDATED",
  ] as const) {
    await db.eventDraft.update({
      where: { eventId: event.id },
      data: { status },
    });
    await rejects(teams.remove(guild, event.id, assigned), /draft/);
    await rejects(
      teams.setCaptain(guild, event.id, first.id, assigned),
      /draft/
    );
    await rejects(teams.confirm(guild, event.id), /draft/);
    await rejects(eventService.finish(guild, event.id), /draft/);
  }
  await db.eventDraft.update({
    where: { eventId: event.id },
    data: { status: "CANCELLED" },
  });
  check(
    (await teams.confirm(guild, event.id)).teamsConfirmedAt,
    "Confirmed teams persisted"
  );
  await rejects(
    teams.create(guild, event.id, { name: "Late team" }),
    /confirmed/
  );
  await teams.setCaptain(guild, event.id, first.id, assigned);
  equal(
    await db.eventTeamMembership.count({
      where: { eventId: event.id, signupId: captain.id },
    }),
    0,
    "Outgoing non-playing captain is removed"
  );
  await teams.setCaptain(
    guild,
    event.id,
    first.id,
    captain.id,
    "NON_PLAYING_CAPTAIN"
  );
  equal(
    (
      await db.eventTeamMembership.findUniqueOrThrow({
        where: { eventId_signupId: { eventId: event.id, signupId: assigned } },
      })
    ).kind,
    "PLAYER",
    "Outgoing playing captain remains a player"
  );
  await teams.setCaptain(
    guild,
    event.id,
    first.id,
    captain.id,
    "PLAYING_CAPTAIN"
  );
  await teams.setCaptain(
    guild,
    event.id,
    first.id,
    captain.id,
    "NON_PLAYING_CAPTAIN"
  );
  await teams.update(guild, event.id, second.id, { playingCapacity: 1 });
  const previous = await db.eventSignup.findUniqueOrThrow({
    where: { id: assigned },
  });
  await teams.transfer(guild, event.id, assigned, second.id);
  const transferred = await db.eventSignup.findUniqueOrThrow({
    where: { id: assigned },
  });
  check(
    previous.teamRoleSyncToken !== transferred.teamRoleSyncToken,
    "Transfer queues new team role token"
  );
  equal(
    previous.roleSyncToken,
    transferred.roleSyncToken,
    "Participant token untouched"
  );
  equal(
    await db.eventTeamMembership.count({ where: { teamId: second.id } }),
    2,
    "Post-confirmation transfer may exceed draft capacity"
  );

  await eventService.withdraw(guild, event.id, a.discordUserId);
  equal(
    await db.eventTeamMembership.count({
      where: { eventId: event.id, signupId: a.id },
    }),
    0,
    "Withdrawal removes assignment"
  );
  equal(
    (await db.eventSignup.findUniqueOrThrow({ where: { id: reserve.id } }))
      .status,
    "CONFIRMED",
    "FIFO promotion preserved"
  );
  equal(
    await db.eventTeamMembership.count({
      where: { eventId: event.id, signupId: reserve.id },
    }),
    0,
    "Promoted reserve remains unassigned"
  );
  const count = await db.eventTeamMembership.count({
    where: { eventId: event.id },
  });
  await eventService.finish(guild, event.id);
  equal(
    await db.eventTeamMembership.count({ where: { eventId: event.id } }),
    count,
    "Finish retains historical memberships"
  );
  await rejects(
    teams.update(guild, event.id, second.id, { name: "Finished" }),
    /active events/
  );
  await rejects(teams.remove(guild, event.id, captain.id), /active events/);
  await rejects(teams.confirm(guild, event.id), /active events/);
});

test("event teams limit name races and legacy Mongo fields", async () => {
  const guild = "event-teams-limit";
  const p = await player(2610);
  const event = await eventService.create(guild, p.discordSnowflake, {
    title: "Limit Cup",
    description: "Synthetic teams",
    terms: "Agree",
  });
  await eventService.open(guild, event.id);
  const other = await eventService.create(
    "event-teams-other",
    p.discordSnowflake,
    {
      title: "Other Cup",
      description: "Synthetic teams",
      terms: "Agree",
    }
  );
  await eventService.open("event-teams-other", other.id);
  const otherSignup = await eventService.signup(
    "event-teams-other",
    other.id,
    p.discordSnowflake,
    {
      answers: {},
      formRevision: other.formRevision,
      acceptedTerms: true,
    }
  );
  const otherTeam = await teams.create("event-teams-other", other.id, {
    name: "Other",
  });
  const otherSecond = await teams.create("event-teams-other", other.id, {
    name: "Other second",
  });
  const duplicates = await Promise.allSettled([
    teams.assign(
      "event-teams-other",
      other.id,
      otherTeam.id,
      otherSignup.id,
      "PLAYING_CAPTAIN"
    ),
    teams.assign(
      "event-teams-other",
      other.id,
      otherSecond.id,
      otherSignup.id,
      "PLAYING_CAPTAIN"
    ),
  ]);
  equal(
    duplicates.filter((r) => r.status === "fulfilled").length,
    1,
    "Concurrent cross-team assignment has one winner"
  );
  equal(
    await db.eventTeamMembership.count({
      where: { eventId: other.id, signupId: otherSignup.id },
    }),
    1,
    "Unique membership persisted"
  );

  await db.$runCommandRaw({
    update: "StandaloneEvent",
    updates: [
      { q: { _id: event.id }, u: { $unset: { teamsConfirmedAt: "" } } },
    ],
  });
  await db.$runCommandRaw({
    update: "EventGuildState",
    updates: [
      {
        q: { guildId: guild },
        u: {
          $unset: {
            activeDraftEventId: "",
            activeDraftRunId: "",
            activeDraftChannelId: "",
          },
        },
      },
    ],
  });
  const guildState = await db.eventGuildState.findUniqueOrThrow({
    where: { guildId: guild },
  });
  equal(
    guildState.activeDraftEventId,
    null,
    "Legacy guild draft ownership absent"
  );
  equal(guildState.activeDraftRunId, null, "Legacy guild run ownership absent");
  equal(
    guildState.activeDraftChannelId,
    null,
    "Legacy guild channel ownership absent"
  );

  const same = await Promise.allSettled([
    teams.create(guild, event.id, { name: "Race" }),
    teams.create(guild, event.id, { name: " RACE " }),
  ]);
  equal(
    same.filter((r) => r.status === "fulfilled").length,
    1,
    "Name race has one winner"
  );
  const first = (await teams.list(guild, event.id))[0];
  await db.$runCommandRaw({
    update: "EventTeam",
    updates: [{ q: { _id: first.id }, u: { $unset: { deletedAt: "" } } }],
  });
  equal(
    (await teams.list(guild, event.id)).length,
    1,
    "Missing deletedAt is live"
  );
  await rejects(
    teams.assign(guild, event.id, first.id, otherSignup.id),
    /confirmed/
  );
  await rejects(
    teams.assign(guild, event.id, otherTeam.id, otherSignup.id),
    /not found/
  );
  await rejects(
    teams.update("event-teams-other", event.id, first.id, { name: "Wrong" })
  );
  await rejects(teams.list("event-teams-other", event.id));
  for (let i = 1; i < 15; i++)
    await teams.create(guild, event.id, { name: "Team " + i });
  const final = await Promise.allSettled([
    teams.create(guild, event.id, { name: "Last A" }),
    teams.create(guild, event.id, { name: "Last B" }),
  ]);
  equal(
    final.filter((r) => r.status === "fulfilled").length,
    1,
    "Limit race has one winner"
  );
  equal(
    (await teams.list(guild, event.id)).length,
    16,
    "Exactly sixteen live teams"
  );
  await rejects(teams.create(guild, event.id, { name: "Too many" }), /16/);

  // Simulate a tombstone created before name keys were released.
  await db.eventTeam.update({
    where: { id: first.id },
    data: { deletedAt: new Date() },
  });
  const replacement = await teams.create(guild, event.id, { name: "Race" });
  check(replacement.id !== first.id, "Legacy tombstone name can be reused");
  await db.$runCommandRaw({
    insert: "EventDraft",
    documents: [
      {
        _id: "legacy-draft",
        eventId: event.id,
        runId: "legacy-run",
        status: "CANCELLED",
        createdAt: { $date: new Date().toISOString() },
        updatedAt: { $date: new Date().toISOString() },
      },
    ],
  });
  const legacy = await db.eventDraft.findUniqueOrThrow({
    where: { eventId: event.id },
  });
  equal(legacy.format, "STANDARD", "Legacy draft uses default format");
  equal(legacy.revision, 0, "Legacy draft revision defaults to zero");
  equal(legacy.cursor, 0, "Legacy cursor defaults to zero");
  equal(legacy.pickCount, 0, "Legacy pick count defaults to zero");
  equal(legacy.orderedTeamIds.length, 0, "Legacy team order empty");
  equal(
    legacy.initialEligibleSignupIds.length,
    0,
    "Legacy eligible pool empty"
  );
  equal(legacy.excludedSignupIds.length, 0, "Legacy exclusions empty");
  equal(legacy.selectedQuestionIds.length, 0, "Legacy questions empty");
  equal(legacy.displayMessageIds.length, 0, "Legacy display messages empty");
  equal(legacy.pickingChannelId, null, "Legacy picking channel absent");
  equal(legacy.invalidationReason, null, "Legacy reason absent");
  await rejects(
    db.eventDraft.create({
      data: { eventId: other.id, runId: legacy.runId, status: "ACTIVE" },
    })
  );
  await db.$runCommandRaw({
    update: "EventSignup",
    updates: [
      {
        q: { _id: otherSignup.id },
        u: { $unset: { teamRoleSyncToken: "", draftDisclosureVersion: "" } },
      },
    ],
  });
  const legacySignup = await db.eventSignup.findUniqueOrThrow({
    where: { id: otherSignup.id },
  });
  equal(legacySignup.teamRoleSyncToken, null, "Legacy team sync token absent");
  equal(
    legacySignup.draftDisclosureVersion,
    null,
    "Legacy disclosure version absent"
  );
});
