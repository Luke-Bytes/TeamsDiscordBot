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
  mockMinecraft([[1160, "Player1160"]]);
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
    });
    const rejected = rejects(pending, /linked Minecraft account changed/);
    // Attach a handler immediately in case a failure occurs before the barrier.
    void rejected.catch(() => undefined);
    await Promise.race([
      entered.promise,
      rejected.then(() => {
        throw new Error("Event edit did not reach verification barrier");
      }),
    ]);
    const changes = await Promise.all([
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
      changes.map((r) => r.count),
      [1, 0],
      "Only first organiser snapshot wins"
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
      [uuid(1161), "Replacement1161", p.minecraftAccounts],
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
        uuid(1161),
        "Replacement1161",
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

test("event identity repair previews, rejects stale evidence, repairs atomically and preserves application history", async () => {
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
