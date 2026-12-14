import {
  db,
  eventTeamTest as test,
  check,
  equal,
  player,
  rejects,
  uuid,
  mockMinecraft,
  restoreMinecraft,
} from "./mongoFixtures";
import { eventService } from "../../src/logic/EventService";
import { eventTeamService as teams } from "../../src/logic/EventTeamService";
import {
  EventDraftService,
  eventDraftService as drafts,
} from "../../src/logic/EventDraftService";
import { updatePlayerIdentityAndEventSignups } from "../../src/logic/EventIdentitySync";

async function fixture(guild: string, numbers: number[], capacity?: number) {
  const players = await Promise.all(numbers.map((n) => player(n)));
  const event = await eventService.create(guild, players[0].discordSnowflake, {
    title: "Draft Cup",
    description: "Synthetic draft",
    terms: "Agree",
    capacity,
  });
  await eventService.open(guild, event.id);
  const application = {
    answers: {},
    formRevision: event.formRevision,
    acceptedTerms: true,
  };
  const signup = (userId: string) =>
    eventService.signup(guild, event.id, userId, application);
  const rows = [];
  for (const p of players) rows.push(await signup(p.discordSnowflake));
  const a = await teams.create(guild, event.id, { name: "Alpha" });
  const b = await teams.create(guild, event.id, { name: "Beta" });
  const input = {
    guildId: guild,
    eventId: event.id,
    channelId: guild + "-channel",
    format: "SNAKE" as const,
    orderedTeamIds: [b.id, a.id],
    selectedQuestionIds: [],
  };
  const resolveChannel = async (id: string) =>
    id === input.channelId ? guild : null;
  const control = (draft: { runId: string; revision: number }) => ({
    guildId: guild,
    eventId: event.id,
    runId: draft.runId,
    expectedRevision: draft.revision,
  });
  const pick = (
    draft: { runId: string; revision: number },
    captainDiscordId: string,
    identifier: string
  ) =>
    drafts.pick({
      ...control(draft),
      channelId: input.channelId,
      captainDiscordId,
      identifier,
    });
  return {
    players,
    event,
    rows,
    a,
    b,
    input,
    resolveChannel,
    control,
    pick,
    signup,
  };
}

test("persistent event draft serializes starts and picks and freezes eligibility before confirmation", async () => {
  const guild = "persistent-draft-integration";
  const f = await fixture(guild, [2701, 2702, 2703, 2704, 2705, 2706, 2707], 6);
  const [a, b, first, second, undrafted, last, reserve] = f.rows;
  await teams.setCaptain(guild, f.event.id, f.a.id, a.id);
  await teams.setCaptain(
    guild,
    f.event.id,
    f.b.id,
    b.id,
    "NON_PLAYING_CAPTAIN"
  );
  await rejects(
    drafts.startDraft(f.input, async () => "other-guild"),
    /channel/
  );
  await rejects(
    drafts.startDraft(
      { ...f.input, orderedTeamIds: [f.a.id, f.a.id] },
      f.resolveChannel
    ),
    /exactly once/
  );
  await rejects(
    drafts.startDraft(
      { ...f.input, selectedQuestionIds: ["missing"] },
      f.resolveChannel
    ),
    /question/
  );
  await teams.assign(guild, f.event.id, f.a.id, first.id);
  await rejects(drafts.startDraft(f.input, f.resolveChannel), /non-captain/);
  await teams.remove(guild, f.event.id, first.id);

  const starts = await Promise.allSettled([
    drafts.startDraft(f.input, f.resolveChannel),
    new EventDraftService().startDraft(f.input, f.resolveChannel),
  ]);
  equal(
    starts.filter((r) => r.status === "fulfilled").length,
    1,
    "One start wins"
  );
  const view = await drafts.getDraft(guild, f.event.id);
  check(view, "Draft persisted");
  equal(
    view.teams.map((t) => t.playingCapacity),
    [3, 2],
    "Ordered balanced capacities"
  );
  equal(view.nextTurn?.captainDiscordId, b.discordUserId, "Manual order");
  equal(view.eligiblePlayers.length, 4, "Only initial confirmed non-captains");
  check(!("answers" in view.eligiblePlayers[0]), "No raw answers projected");
  const restarted = await new EventDraftService().getActiveDraftByChannel(
    guild,
    f.input.channelId
  );
  equal(
    restarted?.draft.runId,
    view.draft.runId,
    "Fresh service recovers durable ownership"
  );
  equal(restarted?.nextTurn, view.nextTurn, "Fresh service recovers turn");
  await rejects(drafts.getDraft("other-guild", f.event.id), /server/);
  equal(
    await drafts.getActiveDraftByChannel("other-guild", f.input.channelId),
    null,
    "Guild scoped"
  );
  await rejects(
    drafts.pick({
      ...f.control(view.draft),
      channelId: "wrong-channel",
      captainDiscordId: b.discordUserId,
      identifier: first.minecraftUsername,
    }),
    /channel/
  );
  await rejects(
    f.pick(view.draft, a.discordUserId, first.minecraftUsername),
    /captain turn/
  );
  await rejects(
    f.pick(view.draft, b.discordUserId, reserve.minecraftUsername),
    /eligible/
  );
  await rejects(
    drafts.confirmTeams(guild, f.event.id, f.control(view.draft)),
    /awaiting/
  );

  await db.player.update({
    where: { discordSnowflake: undrafted.discordUserId },
    data: { latestIGN: last.minecraftUsername.toUpperCase() },
  });
  await rejects(
    f.pick(view.draft, b.discordUserId, last.minecraftUsername),
    /Ambiguous/
  );
  await db.player.update({
    where: { discordSnowflake: undrafted.discordUserId },
    data: { latestIGN: undrafted.minecraftUsername },
  });

  const results = await Promise.allSettled([
    f.pick(view.draft, b.discordUserId, first.minecraftUsername.toLowerCase()),
    f.pick(view.draft, b.discordUserId, "<@!" + first.discordUserId + ">"),
  ]);
  equal(
    results.filter((r) => r.status === "fulfilled").length,
    1,
    "One observed turn commits"
  );
  const afterFirst = await drafts.getDraft(guild, f.event.id);
  check(afterFirst, "First pick persisted");
  equal(afterFirst.draft.pickCount, 1, "One pick count increment");
  equal(
    afterFirst.draft.revision,
    view.draft.revision + 1,
    "One revision increment"
  );
  await rejects(
    f.pick(view.draft, b.discordUserId, second.minecraftUsername),
    /Stale/
  );
  const picked = await db.eventTeamMembership.findUniqueOrThrow({
    where: { eventId_signupId: { eventId: f.event.id, signupId: first.id } },
  });
  equal(picked.draftRunId, view.draft.runId, "Draft provenance");
  await eventService.withdraw(guild, f.event.id, first.discordUserId);
  const afterWithdrawal = await drafts.getDraft(guild, f.event.id);
  check(afterWithdrawal, "Withdrawal persisted");
  equal(afterWithdrawal.draft.cursor, afterFirst.draft.cursor, "No rewind");
  equal(afterWithdrawal.draft.pickCount, 1, "No compensatory pick");
  check(
    afterWithdrawal.draft.excludedSignupIds.includes(first.id),
    "Withdrawn pick permanently excluded"
  );
  equal(
    await db.eventTeamMembership.count({
      where: { eventId: f.event.id, signupId: first.id },
    }),
    0,
    "Draft pick removed"
  );
  equal(
    (await db.eventSignup.findUniqueOrThrow({ where: { id: reserve.id } }))
      .status,
    "CONFIRMED",
    "Reserve promoted"
  );
  await rejects(
    f.pick(afterWithdrawal.draft, a.discordUserId, reserve.minecraftUsername),
    /eligible/
  );
  await eventService.withdraw(guild, f.event.id, undrafted.discordUserId);
  const rejoined = await f.signup(first.discordUserId);
  equal(rejoined.id, first.id, "Stable signup identity on rejoin");
  equal(rejoined.status, "CONFIRMED", "Rejoined as confirmed");

  const beforeSecond = await drafts.getDraft(guild, f.event.id);
  check(beforeSecond, "Second turn persisted");
  await rejects(
    f.pick(beforeSecond.draft, a.discordUserId, first.minecraftUsername),
    /eligible/
  );
  await rejects(
    f.pick(beforeSecond.draft, a.discordUserId, undrafted.minecraftUsername),
    /eligible/
  );
  const next = await f.pick(
    beforeSecond.draft,
    a.discordUserId,
    second.minecraftUsername
  );
  equal(
    next.nextTurn?.teamId,
    f.b.id,
    "Full Alpha skipped in reverse snake round"
  );
  equal(
    next.eligiblePlayers.map((p) => p.id),
    [last.id],
    "Exactly one eligible player left"
  );
  equal(next.draft.status, "ACTIVE", "Last player is not automatically picked");
  mockMinecraft([[2706, "DraftRenamed"]]);
  try {
    await updatePlayerIdentityAndEventSignups(
      f.players[5],
      uuid(2706),
      uuid(2706),
      "DraftRenamed"
    );
  } finally {
    restoreMinecraft();
  }
  await rejects(
    f.pick(next.draft, b.discordUserId, last.minecraftUsername),
    /not found/
  );
  const done = await f.pick(next.draft, b.discordUserId, "draftrenamed");
  equal(
    done.picked?.signupId,
    last.id,
    "IGN change preserves snapshot identity"
  );
  equal(
    done.draft.status,
    "AWAITING_CONFIRMATION",
    "Exhausted draft awaits organiser"
  );
  check(
    await drafts.getActiveDraftByChannel(guild, f.input.channelId),
    "Ownership retained"
  );
  await rejects(eventService.finish(guild, f.event.id), /draft/);
  await rejects(teams.transfer(guild, f.event.id, last.id, f.a.id), /draft/);
  await rejects(
    drafts.confirmTeams(guild, f.event.id, f.control(next.draft)),
    /Stale/
  );
  const completed = await drafts.confirmTeams(
    guild,
    f.event.id,
    f.control(done.draft)
  );
  check(completed.event.teamsConfirmedAt, "Teams confirmed");
  equal(completed.draft?.status, "COMPLETED", "Draft completed atomically");
  equal(
    await drafts.getActiveDraftByChannel(guild, f.input.channelId),
    null,
    "Ownership released"
  );
  await teams.transfer(guild, f.event.id, last.id, f.a.id);
  await eventService.withdraw(guild, f.event.id, last.discordUserId);
  const withdrawn = await db.eventSignup.findUniqueOrThrow({
    where: { id: last.id },
  });
  check(withdrawn.teamRoleSyncToken, "Role revocation queued");
  equal(
    await db.eventTeamMembership.count({
      where: { eventId: f.event.id, signupId: last.id },
    }),
    0,
    "Post-confirmation withdrawal removes membership"
  );
  await eventService.finish(guild, f.event.id);
  await rejects(drafts.startDraft(f.input, f.resolveChannel), /not active/);
});

test("captain withdrawal invalidates and cancellation retains resources before a fresh draft completes", async () => {
  const guild = "persistent-draft-cancel";
  const f = await fixture(guild, [2711, 2712, 2713, 2714]);
  const [a, b, first, second] = f.rows;
  await teams.setCaptain(guild, f.event.id, f.a.id, a.id);
  await teams.setCaptain(guild, f.event.id, f.b.id, b.id);
  await db.eventTeam.update({
    where: { id: f.b.id },
    data: { discordRoleId: "retained-role" },
  });
  const started = await drafts.startDraft(f.input, f.resolveChannel);
  const picked = await f.pick(
    started.draft,
    b.discordUserId,
    first.minecraftUsername
  );
  await eventService.withdraw(guild, f.event.id, a.discordUserId);
  const invalid = await drafts.getDraft(guild, f.event.id);
  check(invalid, "Invalidated draft persisted");
  equal(invalid.draft.status, "INVALIDATED", "Captain withdrawal invalidates");
  check(
    await drafts.getActiveDraftByChannel(guild, f.input.channelId),
    "Invalid draft still owns channel"
  );
  await rejects(
    f.pick(invalid.draft, b.discordUserId, second.minecraftUsername),
    /not accepting/
  );
  await rejects(drafts.cancel(f.control(picked.draft)), /Stale/);
  const cancelled = await drafts.cancel(f.control(invalid.draft));
  equal(cancelled.draft.status, "CANCELLED", "Cancelled");
  equal(
    await db.eventTeamMembership.count({
      where: { eventId: f.event.id, draftRunId: started.draft.runId },
    }),
    0,
    "Only run picks removed"
  );
  equal(
    await db.eventTeamMembership.count({ where: { eventId: f.event.id } }),
    1,
    "Surviving captain retained"
  );
  equal(
    (await db.eventTeam.findUniqueOrThrow({ where: { id: f.b.id } }))
      .discordRoleId,
    "retained-role",
    "Role retained"
  );
  equal(
    await drafts.getActiveDraftByChannel(guild, f.input.channelId),
    null,
    "Cancellation releases ownership"
  );
  await f.signup(a.discordUserId);
  await teams.setCaptain(guild, f.event.id, f.a.id, a.id);
  const restarted = await drafts.startDraft(f.input, f.resolveChannel);
  check(restarted.draft.runId !== started.draft.runId, "New run ID");
  equal(restarted.draft.revision, 0, "Fresh revision");
  equal(restarted.eligiblePlayers.length, 2, "New snapshot");
  await rejects(
    f.pick(started.draft, b.discordUserId, first.minecraftUsername),
    /Stale/
  );
  await eventService.withdraw(guild, f.event.id, first.discordUserId);
  await eventService.withdraw(guild, f.event.id, second.discordUserId);
  const exhausted = await drafts.getDraft(guild, f.event.id);
  check(exhausted, "Withdrawal completion persisted");
  equal(
    exhausted.draft.status,
    "AWAITING_CONFIRMATION",
    "Undrafted withdrawals exhaust pool"
  );
  await drafts.confirmTeams(guild, f.event.id, f.control(exhausted.draft));
});

test("zero-pick draft and insufficient players and late confirmations", async () => {
  const guild = "persistent-draft-zero";
  const f = await fixture(guild, [2721, 2722]);
  const [a, b] = f.rows;
  await teams.setCaptain(
    guild,
    f.event.id,
    f.a.id,
    a.id,
    "NON_PLAYING_CAPTAIN"
  );
  await teams.setCaptain(guild, f.event.id, f.b.id, b.id);
  await rejects(drafts.startDraft(f.input, f.resolveChannel), /Not enough/);
  await teams.setCaptain(guild, f.event.id, f.a.id, a.id);
  const zero = await drafts.startDraft(f.input, f.resolveChannel);
  equal(zero.draft.status, "AWAITING_CONFIRMATION", "Valid captain-only draft");
  equal(zero.draft.pickCount, 0, "No picks");
  const late = await player(2723);
  const row = await f.signup(late.discordSnowflake);
  equal(row.status, "CONFIRMED", "Late signup confirmed");
  const persisted = await drafts.getDraft(guild, f.event.id);
  check(persisted, "Draft persisted");
  equal(persisted.eligiblePlayers.length, 0, "Late confirmation excluded");
  equal(
    persisted.draft.revision,
    zero.draft.revision,
    "Late confirmation does not mutate draft"
  );
  await eventService.close(guild, f.event.id);
  await rejects(eventService.setQuestions(guild, f.event.id, []), /draft/);
  await drafts.confirmTeams(guild, f.event.id, f.control(zero.draft));
  await rejects(drafts.startDraft(f.input, f.resolveChannel), /confirmed/);
});
