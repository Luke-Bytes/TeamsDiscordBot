import {
  db,
  test,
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
