import {
  db,
  identityMaintenanceTest as test,
  equal,
  check,
  player,
  uuid,
  barrier,
  rejects,
  season,
  mockMinecraft,
  restoreMinecraft,
} from "./mongoFixtures";
import { bulkRefreshIGNs } from "../../src/logic/BulkIGNRefresh";
import type { EventTransaction } from "../../src/logic/EventTransaction";
import { eventService as events } from "../../src/logic/EventService";
import { updatePlayerIdentityAndEventSignups } from "../../src/logic/EventIdentitySync";
import { RegistrationIdentity } from "../../src/database/RegistrationIdentity";
import { GameInstance } from "../../src/database/GameInstance";
import {
  applyEventIdentityRepair,
  planEventIdentityRepair,
} from "../../src/logic/EventIdentityRepair";

test("organiser identity changes reject stale event edit and game admission", async () => {
  const s = await season(106);
  const p = await player(1160);
  const game = GameInstance.getInstance();
  game.beginConfirmedAnnouncement();
  const guild = "identity-overlap-guild";
  const event = await events.create(guild, p.discordSnowflake, {
    title: "Identity overlap",
    description: "Synthetic",
    terms: "Agree",
  });
  await events.open(guild, event.id);
  const form = {
    answers: {},
    acceptedTerms: true,
    formRevision: (await events.get(guild, event.id)).formRevision,
  };
  const signup = await events.signup(guild, event.id, p.discordSnowflake, form);
  mockMinecraft([
    [1160, "Player1160"],
    [1161, "Replacement1161"],
    [1162, "Replacement1162"],
  ]);
  const originalIdentity = events.identity;
  const entered = barrier(),
    release = barrier();
  let pending: Promise<unknown> | undefined;
  try {
    const prepared = await RegistrationIdentity.prepare(
      p.discordSnowflake,
      game.getLifecycleToken(),
      p,
      "Player1160"
    );
    check("identity" in prepared, "Game registration prepared");
    events.identity = async (...args) => {
      const identity = await originalIdentity.apply(events, args);
      entered.release();
      await release.promise;
      return identity;
    };
    pending = events.signup(guild, event.id, p.discordSnowflake, {
      ...form,
      editing: true,
      expectedSignupUpdatedAt: signup.updatedAt,
      minecraftUsername: "Player1160",
    });
    const rejected = rejects(
      pending,
      /linked Minecraft account changed|newer Minecraft verification/i
    );
    // Attach a handler immediately in case a failure occurs before the barrier.
    void rejected.catch(() => undefined);
    await Promise.race([
      entered.promise,
      rejected.then(() => {
        throw new Error("Event edit did not reach verification barrier");
      }),
    ]);
    const changes = await Promise.allSettled([
      updatePlayerIdentityAndEventSignups(
        p,
        uuid(1160),
        uuid(1161),
        "Replacement1161"
      ),
      updatePlayerIdentityAndEventSignups(
        p,
        uuid(1160),
        uuid(1162),
        "Replacement1162"
      ),
    ]);
    equal(
      changes.filter((r) => r.status === "fulfilled" && r.value.count === 1)
        .length,
      1,
      "Exactly one organiser snapshot wins"
    );
    release.release();
    await rejected;
    const admission = await game.addPlayerByDiscordId(
      p.discordSnowflake,
      "Player1160",
      prepared.identity
    );
    check(admission.error, "Stale game identity rejected");
    equal(game.getPlayers().length, 0, "Stale identity absent from roster");
    const stored = await db.player.findUniqueOrThrow({ where: { id: p.id } });
    equal(
      [
        stored.primaryMinecraftAccount,
        stored.latestIGN,
        stored.minecraftAccounts,
      ],
      [
        stored.primaryMinecraftAccount,
        stored.latestIGN,
        [...p.minecraftAccounts, uuid(1160), stored.latestIGN],
      ],
      "Winner and historical names preserved"
    );
    const saved = await db.eventSignup.findUniqueOrThrow({
      where: { id: signup.id },
    });
    equal(
      [
        saved.minecraftUUID,
        saved.minecraftUsername,
        saved.status,
        saved.queuedAt,
        saved.answers,
      ],
      [
        stored.primaryMinecraftAccount,
        stored.latestIGN,
        signup.status,
        signup.queuedAt,
        signup.answers,
      ],
      "Active application retains queue and answers with new identity"
    );
    // Registration may initialise statistics before its final stale check, but
    // it must never award a result or create duplicates.
    const stats = await db.playerStats.findMany({
      where: { playerId: p.id, seasonId: s.id },
    });
    equal(
      stats.map((row) => [row.elo, row.wins, row.losses]),
      [[1000, 0, 0]],
      "Only empty statistics exist after rejected admission"
    );
  } finally {
    release.release();
    try {
      await pending?.catch(() => undefined);
    } finally {
      events.identity = originalIdentity;
      restoreMinecraft();
      game.reset();
    }
  }
});

test("normal registration reconciles no-op and first-link event identities transactionally", async () => {
  await season(107);
  const a = await player(1240);
  const b = await player(1241);
  const game = GameInstance.getInstance();
  game.beginConfirmedAnnouncement();
  const guild = "registration-identity-projection";
  const event = await events.create(guild, a.discordSnowflake, {
    title: "Identity projection",
    description: "Synthetic",
    terms: "Agree",
  });
  await events.open(guild, event.id);
  const form = {
    answers: {},
    acceptedTerms: true,
    formRevision: (await events.get(guild, event.id)).formRevision,
  };
  const first = await events.signup(guild, event.id, a.discordSnowflake, form);
  const second = await events.signup(guild, event.id, b.discordSnowflake, form);
  const stale = await db.eventSignup.update({
    where: { id: first.id },
    data: { minecraftUsername: "StaleName" },
  });
  // Simulate a legacy application with an unlinked Player and conflicting UUID.
  await db.player.update({
    where: { id: b.id },
    data: { primaryMinecraftAccount: null, latestIGN: null },
  });
  const conflict = await db.eventSignup.update({
    where: { id: second.id },
    data: { minecraftUUID: uuid(1242), minecraftUsername: "LegacyName" },
  });
  try {
    const unchanged = await game.addPlayerByDiscordId(a.discordSnowflake, "");
    check(unchanged.error === false, "Verified no-op admitted");
    const repaired = await db.eventSignup.findUniqueOrThrow({
      where: { id: first.id },
    });
    equal(
      repaired,
      { ...stale, minecraftUsername: a.latestIGN },
      "No-op repairs signup without changing application evidence"
    );
    const denied = await game.addPlayerByDiscordId(
      b.discordSnowflake,
      "Player1241"
    );
    check(denied.error, "Conflicting legacy signup blocks normal first link");
    equal(
      (await db.player.findUniqueOrThrow({ where: { id: b.id } }))
        .primaryMinecraftAccount,
      null,
      "No account linked on conflict"
    );
    equal(
      await db.eventSignup.findUniqueOrThrow({ where: { id: second.id } }),
      conflict,
      "Conflicting application remains untouched"
    );
    const compatible = await db.eventSignup.update({
      where: { id: second.id },
      data: { minecraftUUID: uuid(1241) },
    });
    const linked = await game.addPlayerByDiscordId(
      b.discordSnowflake,
      "Player1241"
    );
    check(linked.error === false, "Compatible first link admitted");
    equal(
      (await db.player.findUniqueOrThrow({ where: { id: b.id } }))
        .primaryMinecraftAccount,
      uuid(1241),
      "Verified UUID linked"
    );
    equal(
      await db.eventSignup.findUniqueOrThrow({ where: { id: second.id } }),
      { ...compatible, minecraftUsername: "Player1241" },
      "First link synchronises signup and preserves its edit token"
    );
  } finally {
    game.reset();
  }
});

test("account correction respects frozen game evidence after application withdrawal", async () => {
  const p = await player(1250);
  const guild = "withdrawn-frozen-identity";
  const event = await events.create(guild, p.discordSnowflake, {
    title: "Frozen identity",
    description: "Synthetic",
    terms: "Agree",
  });
  await events.open(guild, event.id);
  const signup = await events.signup(guild, event.id, p.discordSnowflake, {
    answers: {},
    acceptedTerms: true,
    formRevision: (await events.get(guild, event.id)).formRevision,
  });
  const snapshot = {
    signupId: signup.id,
    discordUserId: p.discordSnowflake,
    minecraftUUID: uuid(1250),
    minecraftUsername: "Player1250",
    teamId: "synthetic-team",
    sideId: "synthetic-side",
  };
  // Seed frozen game evidence directly in the isolated test namespace.
  const game = await db.eventGame.create({
    data: {
      eventId: event.id,
      number: 1,
      requestId: "withdrawn-frozen-identity",
      title: "Synthetic locked match",
      type: "PRACTICE",
      availabilityStatus: "CLOSED",
      scheduledAt: new Date("2026-01-01"),
      map: "Synthetic",
      settings: "",
      sides: [],
      invitedTeams: [],
      teamIds: [],
      deliveries: [],
      availability: [
        {
          teamId: snapshot.teamId,
          verified: true,
          eligible: [snapshot],
          available: [snapshot],
        },
      ],
      participants: [],
      recordedTeamIds: [],
      audit: [
        { action: "LOCK_ROSTER", actor: p.discordSnowflake, at: new Date() },
      ],
      createdBy: p.discordSnowflake,
    },
  });
  const withdrawn = await events.withdraw(guild, event.id, p.discordSnowflake);
  mockMinecraft([[1251, "Replacement1251"]]);
  try {
    await rejects(
      updatePlayerIdentityAndEventSignups(
        p,
        uuid(1250),
        uuid(1251),
        "Replacement1251"
      ),
      /locked or ongoing/
    );
    equal(
      (await db.player.findUniqueOrThrow({ where: { id: p.id } }))
        .primaryMinecraftAccount,
      uuid(1250),
      "Withdrawal cannot bypass correction gate"
    );
    await db.eventGame.update({
      where: { id: game.id },
      data: { status: "ABANDONED" },
    });
    equal(
      (
        await updatePlayerIdentityAndEventSignups(
          p,
          uuid(1250),
          uuid(1251),
          "Replacement1251"
        )
      ).count,
      1,
      "Correction allowed after the game is resolved"
    );
    const saved = await db.eventSignup.findUniqueOrThrow({
      where: { id: signup.id },
    });
    equal(
      [saved.minecraftUUID, saved.minecraftUsername, saved.updatedAt],
      [
        withdrawn.minecraftUUID,
        withdrawn.minecraftUsername,
        withdrawn.updatedAt,
      ],
      "Withdrawn application history preserved"
    );
    equal(
      (await db.eventGame.findUniqueOrThrow({ where: { id: game.id } }))
        .availability,
      game.availability,
      "Frozen availability preserved"
    );
  } finally {
    restoreMinecraft();
  }
});

test("event identity repair previews rejects stale evidence repairs atomically and preserves application history", async () => {
  const a = await player(1180);
  const b = await player(1181);
  const outside = await player(1182);
  const guild = "identity-repair-guild";
  const event = await events.create(guild, a.discordSnowflake, {
    title: "Identity repair",
    description: "Synthetic",
    terms: "Agree",
  });
  await events.open(guild, event.id);
  const form = {
    answers: {},
    acceptedTerms: true,
    formRevision: (await events.get(guild, event.id)).formRevision,
  };
  const signup = await events.signup(guild, event.id, a.discordSnowflake, form);
  await events.signup(guild, event.id, b.discordSnowflake, form);
  const otherGuild = "identity-repair-other-guild";
  const other = await events.create(otherGuild, a.discordSnowflake, {
    title: "Other event",
    description: "Synthetic",
    terms: "Agree",
  });
  await events.open(otherGuild, other.id);
  const otherSignup = await events.signup(
    otherGuild,
    other.id,
    a.discordSnowflake,
    {
      ...form,
      formRevision: (await events.get(otherGuild, other.id)).formRevision,
    }
  );
  await db.player.update({
    where: { id: outside.id },
    data: { minecraftAccounts: { push: uuid(1181).toUpperCase() } },
  });
  const target = {
    guildId: guild,
    eventId: event.id,
    database: "isolated-test",
  };
  const lookup = async (id: string) =>
    id === uuid(1180) ? "Renamed1180" : "Renamed1181";
  const preview = await planEventIdentityRepair(target, db, lookup);
  equal(
    preview.entries.map((entry) => entry.classification).sort(),
    ["ownership-conflict", "repair"],
    "Global ownership conflict is not an automatic repair"
  );
  equal(
    preview.affectedEvents.sort(),
    [event.id, other.id].sort(),
    "Cross-event compatibility impact is reviewed"
  );
  equal(
    await db.eventSignup.findUnique({ where: { id: signup.id } }),
    signup,
    "Dry-run does not write signups"
  );
  equal(
    await db.player.findUnique({ where: { id: a.id } }),
    a,
    "Dry-run does not write Player"
  );
  await db.eventSignup.update({
    where: { id: otherSignup.id },
    data: { minecraftUsername: "StaleOther" },
  });
  await rejects(
    applyEventIdentityRepair(
      target,
      preview.fingerprint,
      () => undefined,
      db,
      lookup
    ),
    /stale/
  );
  const reviewed = await planEventIdentityRepair(target, db, lookup);
  const before = await db.eventSignup.findUniqueOrThrow({
    where: { id: otherSignup.id },
  });
  const result = await applyEventIdentityRepair(
    target,
    reviewed.fingerprint,
    () => undefined,
    db,
    lookup
  );
  equal(result.failed, 0, "Safe repair commits");
  check(result.protectedUnchanged, "No protected records changed");
  check(
    result.permittedChangesMatch,
    "Exact reviewed identity fields verified"
  );
  equal(
    result.unresolved.map((entry) => entry.classification),
    ["ownership-conflict"],
    "Conflict remains visible"
  );
  const updated = await db.player.findUniqueOrThrow({ where: { id: a.id } });
  equal(
    [
      updated.primaryMinecraftAccount,
      updated.latestIGN,
      updated.minecraftAccounts,
    ],
    [
      a.primaryMinecraftAccount,
      "Renamed1180",
      [...a.minecraftAccounts, "Renamed1180"],
    ],
    "Canonical UUID is stable, verified name recorded once"
  );
  equal(
    await db.eventSignup.findUnique({ where: { id: signup.id } }),
    { ...signup, minecraftUsername: "Renamed1180" },
    "All other signup fields remain unchanged"
  );
  equal(
    await db.eventSignup.findUnique({ where: { id: otherSignup.id } }),
    { ...before, minecraftUsername: "Renamed1180" },
    "Other active event synced without changing edit token"
  );
  const repeated = await planEventIdentityRepair(target, db, lookup);
  check(
    !repeated.entries.some((entry) => entry.classification === "repair"),
    "Repeated preview contains no redundant writes"
  );
  await rejects(
    planEventIdentityRepair({ ...target, guildId: otherGuild }, db, lookup),
    /absent/
  );
});

test("bulk IGN maintenance is read-only in preview and preserves frozen identity evidence on apply", async () => {
  const linked = await player(1290);
  const blank = await player(1291, false);
  const legacy = await player(1292, false);
  const invalid = await player(1293, false);
  const conflict = await player(1294);
  const duplicateA = await player(1295);
  const duplicateB = await player(1296);
  const unavailable = await player(1297);
  await db.player.update({
    where: { id: legacy.id },
    data: { minecraftAccounts: ["LegacyOnly"] },
  });
  await db.player.update({
    where: { id: invalid.id },
    data: { primaryMinecraftAccount: "Malformed" },
  });
  await db.player.update({
    where: { id: blank.id },
    data: { latestIGN: null, primaryMinecraftAccount: null },
  });
  await db.player.update({
    where: { id: legacy.id },
    data: { minecraftAccounts: { push: uuid(1294).toUpperCase() } },
  });
  const guild = "bulk-identity-test";
  const event = await events.create(guild, linked.discordSnowflake, {
    title: "Bulk identity",
    description: "Synthetic",
    terms: "Agree",
  });
  await events.open(guild, event.id);
  const signup = await events.signup(guild, event.id, linked.discordSnowflake, {
    answers: {},
    acceptedTerms: true,
    formRevision: (await events.get(guild, event.id)).formRevision,
  });
  const snapshot = {
    signupId: signup.id,
    discordUserId: linked.discordSnowflake,
    minecraftUUID: uuid(1290),
    minecraftUsername: "Player1290",
    teamId: "synthetic-team",
    sideId: "synthetic-side",
  };
  const game = await db.eventGame.create({
    data: {
      eventId: event.id,
      number: 1,
      requestId: "bulk-frozen-identity",
      title: "Synthetic frozen match",
      type: "PRACTICE",
      availabilityStatus: "CLOSED",
      scheduledAt: new Date("2026-01-01"),
      map: "Synthetic",
      settings: "",
      sides: [],
      invitedTeams: [],
      teamIds: [],
      deliveries: [],
      availability: [
        {
          teamId: snapshot.teamId,
          verified: true,
          eligible: [snapshot],
          available: [snapshot],
        },
      ],
      participants: [],
      recordedTeamIds: [],
      audit: [],
      createdBy: linked.discordSnowflake,
    },
  });
  const names = new Map([
    [uuid(1290), "Renamed1290"],
    [uuid(1294), "Renamed1294"],
    [uuid(1295), "SameName"],
    [uuid(1296), "samename"],
  ]);
  const lookup = async (id: string) => names.get(id) ?? null;
  const before = await db.player.findMany({ orderBy: { id: "asc" } });
  const outcomes = new Map<string, string>();
  const run = (apply: boolean) =>
    bulkRefreshIGNs(
      db,
      apply,
      (result) => outcomes.set(result.playerId, result.outcome),
      lookup,
      async () => undefined
    );
  const preview = await run(false);
  equal(preview.counts.proposed, 1, "Only verified unambiguous name proposed");
  equal(
    outcomes.get(legacy.id),
    "incomplete-identity",
    "Legacy claim classified"
  );
  equal(
    outcomes.get(invalid.id),
    "invalid-identity",
    "Malformed UUID classified"
  );
  equal(
    outcomes.get(conflict.id),
    "ownership-conflict",
    "Legacy ownership blocks refresh"
  );
  equal(
    outcomes.get(duplicateA.id),
    "ambiguous-verified-name",
    "Duplicate name blocks first owner"
  );
  equal(
    outcomes.get(duplicateB.id),
    "ambiguous-verified-name",
    "Duplicate name blocks second owner"
  );
  equal(
    outcomes.get(unavailable.id),
    "provider-unavailable",
    "Outage is inconclusive"
  );
  check(preview.counts.unlinked > 0, "Unlinked profiles skipped");
  equal(
    await db.player.findMany({ orderBy: { id: "asc" } }),
    before,
    "Preview writes no Player records"
  );
  equal(
    await db.eventSignup.findUnique({ where: { id: signup.id } }),
    signup,
    "Preview writes no signup"
  );
  const applied = await run(true);
  equal(
    applied.counts.updated,
    1,
    "Only compatible same-account change applied"
  );
  equal(applied.signupWrites, 1, "Exactly one compatibility update");
  const updated = await db.player.findUniqueOrThrow({
    where: { id: linked.id },
  });
  equal(
    [
      updated.primaryMinecraftAccount,
      updated.latestIGN,
      updated.minecraftAccounts,
    ],
    [
      linked.primaryMinecraftAccount,
      "Renamed1290",
      [...linked.minecraftAccounts, "Renamed1290"],
    ],
    "Verified name recorded without changing account"
  );
  equal(
    await db.eventSignup.findUnique({ where: { id: signup.id } }),
    { ...signup, minecraftUsername: "Renamed1290" },
    "Application edit token and nonidentity fields retained"
  );
  equal(
    await db.eventGame.findUnique({ where: { id: game.id } }),
    game,
    "Frozen game unchanged"
  );
  equal(
    (await db.player.findMany({ orderBy: { id: "asc" } })).filter(
      (p) => p.id !== linked.id
    ),
    before.filter((p) => p.id !== linked.id),
    "All unrelated Player records unchanged"
  );
  const repeated = await run(true);
  equal(
    repeated.playerWrites + repeated.signupWrites,
    0,
    "Repeated apply has no writes"
  );
});

test("event repair stops after lost commit acknowledgement and resumes without changing frozen history", async () => {
  const a = await player(1300);
  const b = await player(1301);
  const historical = await player(1302);
  const guild = "repair-resumption-guild";
  const event = await events.create(guild, a.discordSnowflake, {
    title: "Repair resumption",
    description: "Synthetic",
    terms: "Agree",
  });
  await events.open(guild, event.id);
  const form = {
    answers: {},
    acceptedTerms: true,
    formRevision: (await events.get(guild, event.id)).formRevision,
  };
  const signup = await events.signup(guild, event.id, a.discordSnowflake, form);
  const second = await events.signup(guild, event.id, b.discordSnowflake, form);
  const former = await events.signup(
    guild,
    event.id,
    historical.discordSnowflake,
    form
  );
  await events.withdraw(guild, event.id, historical.discordSnowflake);
  const withdrawn = await db.eventSignup.findUniqueOrThrow({
    where: { id: former.id },
  });
  const team = await db.eventTeam.create({
    data: {
      eventId: event.id,
      name: "Synthetic Alpha",
      nameKey: "synthetic alpha",
      discordRoleId: "synthetic-role",
      discordTextChannelId: "synthetic-text",
      discordVoiceChannelId: "synthetic-voice",
    },
  });
  const otherTeam = await db.eventTeam.create({
    data: {
      eventId: event.id,
      name: "Synthetic Beta",
      nameKey: "synthetic beta",
    },
  });
  const membership = await db.eventTeamMembership.create({
    data: {
      eventId: event.id,
      teamId: team.id,
      signupId: signup.id,
      kind: "PLAYING_CAPTAIN",
    },
  });
  const draft = await db.eventDraft.create({
    data: {
      eventId: event.id,
      runId: "repair-resumption-draft",
      status: "ACTIVE",
      orderedTeamIds: [team.id, otherTeam.id],
      initialEligibleSignupIds: [second.id],
      pickingChannelId: "synthetic-picking",
      displayMessageIds: ["synthetic-message"],
    },
  });
  const snapshot = {
    signupId: signup.id,
    discordUserId: a.discordSnowflake,
    minecraftUUID: uuid(1300),
    minecraftUsername: "Player1300",
    teamId: "synthetic-team",
    sideId: "synthetic-side",
  };
  const game = await db.eventGame.create({
    data: {
      eventId: event.id,
      number: 1,
      requestId: "repair-resumption-frozen",
      title: "Synthetic frozen match",
      type: "PRACTICE",
      availabilityStatus: "CLOSING",
      scheduledAt: new Date("2026-01-01"),
      map: "Synthetic",
      settings: "",
      sides: [],
      invitedTeams: [],
      teamIds: [],
      deliveries: [],
      availability: [
        {
          teamId: snapshot.teamId,
          verified: true,
          eligible: [snapshot],
          available: [snapshot],
        },
      ],
      participants: [],
      recordedTeamIds: [],
      audit: [],
      createdBy: a.discordSnowflake,
    },
  });
  const target = {
    guildId: guild,
    eventId: event.id,
    database: "isolated-test",
  };
  const lookup = async (id: string) =>
    id === uuid(1300) ? "Renamed1300" : "Renamed1301";
  await rejects(planEventIdentityRepair(target, db, lookup), /recovery/);
  const frozen = await db.eventGame.update({
    where: { id: game.id },
    data: { availabilityStatus: "CLOSED" },
  });
  const plan = await planEventIdentityRepair(target, db, lookup);
  equal(plan.plannedPlayerWrites, 2, "Two independent repairs reviewed");
  let transactions = 0;
  // Use real Prisma transactions; inject acknowledgement loss only after
  // the first actual commit has completed.
  const lostAck = new Proxy(db, {
    get(client, property) {
      if (property === "$transaction")
        return async (work: (tx: EventTransaction) => Promise<unknown>) => {
          await db.$transaction(work);
          transactions++;
          throw new Error("Synthetic lost acknowledgement");
        };
      return Reflect.get(client, property);
    },
  });
  const interrupted = await applyEventIdentityRepair(
    target,
    plan.fingerprint,
    () => undefined,
    lostAck,
    lookup
  );
  equal(transactions, 1, "No further writes after unconfirmed commit");
  equal(
    interrupted.committed,
    0,
    "Lost acknowledgement is not counted as confirmed"
  );
  equal(interrupted.unconfirmed, 1, "Unknown outcome reported");
  equal(interrupted.notAttempted, 1, "Remaining repair not attempted");
  check(
    interrupted.protectedUnchanged && interrupted.permittedChangesMatch,
    "Actual changes match one atomic repair"
  );
  await rejects(
    applyEventIdentityRepair(
      target,
      plan.fingerprint,
      () => undefined,
      db,
      lookup
    ),
    /stale/
  );
  const remaining = await planEventIdentityRepair(target, db, lookup);
  equal(remaining.plannedPlayerWrites, 1, "Resume only the remaining change");
  const resumed = await applyEventIdentityRepair(
    target,
    remaining.fingerprint,
    () => undefined,
    db,
    lookup
  );
  equal(resumed.committed, 1, "Remaining repair confirmed");
  equal(resumed.unresolved.length, 0, "No discrepancies remain");
  check(
    resumed.protectedUnchanged && resumed.permittedChangesMatch,
    "Resumption preserves reviewed evidence"
  );
  equal(
    await db.eventGame.findUnique({ where: { id: game.id } }),
    frozen,
    "Frozen game remains identical"
  );
  equal(
    await db.eventSignup.findUnique({ where: { id: former.id } }),
    withdrawn,
    "Withdrawn application remains identical"
  );
  equal(
    await db.eventTeam.findUnique({ where: { id: team.id } }),
    team,
    "Team and resource references unchanged"
  );
  equal(
    await db.eventTeam.findUnique({ where: { id: otherTeam.id } }),
    otherTeam,
    "Other team unchanged"
  );
  equal(
    await db.eventTeamMembership.findUnique({ where: { id: membership.id } }),
    membership,
    "Captain assignment unchanged"
  );
  equal(
    await db.eventDraft.findUnique({ where: { id: draft.id } }),
    draft,
    "Active draft state unchanged"
  );
});
