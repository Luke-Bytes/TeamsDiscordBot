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
