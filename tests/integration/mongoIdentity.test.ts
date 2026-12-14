import {
  db,
  test,
  identityMaintenanceTest,
  check,
  equal,
  player,
  season,
  uuid,
  mockMinecraft,
  restoreMinecraft,
  barrier,
  rejects,
} from "./mongoFixtures";
import { GameInstance } from "../../src/database/GameInstance";
import { RegistrationIdentity } from "../../src/database/RegistrationIdentity";
import { PrismaUtils } from "../../src/util/PrismaUtils";
import PunishCommand from "../../src/commands/PunishCommand";
import { PermissionsUtil } from "../../src/util/PermissionsUtil";

identityMaintenanceTest(
  "identity first returning rename and stale registration",
  async () => {
    await season(101);
    const game = GameInstance.getInstance();
    game.beginConfirmedAnnouncement();
    const legacy = await player(101, false);
    // Explicit null and missing fields are distinct in MongoDB.
    await db.$runCommandRaw({
      update: "Player",
      updates: [
        {
          q: { _id: legacy.id },
          u: {
            $unset: { primaryMinecraftAccount: "" },
            $set: { latestIGN: null },
          },
        },
      ],
    });
    mockMinecraft([
      [101, "Player101"],
      [102, "Player102"],
    ]);
    try {
      const first = await game.addPlayerByDiscordId(
        legacy.discordSnowflake,
        "Player101"
      );
      equal(first.error, false, "Legacy registration succeeds");
      check(
        (await db.player.findUniqueOrThrow({ where: { id: legacy.id } }))
          .primaryMinecraftAccount === uuid(101),
        "Identity persisted"
      );
      equal(game.getPlayers().length, 1, "One roster player");
      check(
        (await game.addPlayerByDiscordId(legacy.discordSnowflake, "Player101"))
          .error,
        "Duplicate rejected"
      );
      const fresh = "100000000000000102";
      equal(
        (await game.addPlayerByDiscordId(fresh, "Player102")).error,
        false,
        "New player registered"
      );
      const stored = await db.player.findUniqueOrThrow({
        where: { discordSnowflake: fresh },
      });
      equal(
        await db.playerStats.count({ where: { playerId: stored.id } }),
        1,
        "Stats created once"
      );
      game.reset();
      game.beginConfirmedAnnouncement();
      mockMinecraft([[101, "Renamed101"]]);
      equal(
        (await game.addPlayerByDiscordId(legacy.discordSnowflake, "Renamed101"))
          .error,
        false,
        "Returning rename succeeds"
      );
      const renamed = await db.player.findUniqueOrThrow({
        where: { id: legacy.id },
      });
      equal(
        renamed.minecraftAccounts,
        ["Player101", "Renamed101"],
        "History preserved"
      );
      const prepared = await RegistrationIdentity.prepare(
        legacy.discordSnowflake,
        game.getLifecycleToken(),
        renamed,
        "Renamed101"
      );
      check("identity" in prepared, "Identity prepared");
      game.reset();
      game.beginConfirmedAnnouncement();
      check(
        (
          await game.addPlayerByDiscordId(
            legacy.discordSnowflake,
            "Renamed101",
            prepared.identity
          )
        ).error,
        "Replacement rejects stale evidence"
      );
      equal(game.getPlayers().length, 0, "Replacement roster empty");
      check(
        (await game.addPlayerByDiscordId("100000000000000199", "Unknown199"))
          .error,
        "Unknown Mojang profile rejected"
      );
      equal(
        await db.player.count({
          where: { discordSnowflake: "100000000000000199" },
        }),
        0,
        "Failed identity creates no player"
      );
    } finally {
      restoreMinecraft();
      game.reset();
    }
  }
);

identityMaintenanceTest(
  "identity competing claims and conditional stale profile",
  async () => {
    await season(102);
    const game = GameInstance.getInstance();
    game.beginConfirmedAnnouncement();
    const a = await player(110, false);
    const b = await player(111, false);
    mockMinecraft([
      [110, "Shared110"],
      [112, "Player112"],
    ]);
    try {
      const results = await Promise.all(
        [a, b].map((p) =>
          game.addPlayerByDiscordId(p.discordSnowflake, "Shared110")
        )
      );
      equal(
        results.filter((r) => r.error === false).length,
        1,
        "Exactly one claim"
      );
      equal(
        await db.player.count({
          where: { primaryMinecraftAccount: uuid(110) },
        }),
        1,
        "Exactly one persisted owner"
      );
      equal(game.getPlayers().length, 1, "Exactly one admitted");
      const stale = await player(112, false);
      const prepared = await RegistrationIdentity.prepare(
        stale.discordSnowflake,
        game.getLifecycleToken(),
        stale,
        "Player112"
      );
      check("identity" in prepared, "Prepared stale profile");
      await db.player.update({
        where: { id: stale.id },
        data: { latestIGN: "Other112" },
      });
      check(
        (
          await game.addPlayerByDiscordId(
            stale.discordSnowflake,
            "Player112",
            prepared.identity
          )
        ).error,
        "CAS rejects stale snapshot"
      );
      equal(
        (await db.player.findUniqueOrThrow({ where: { id: stale.id } }))
          .latestIGN,
        "Other112",
        "Concurrent identity preserved"
      );
    } finally {
      restoreMinecraft();
      game.reset();
    }
  }
);

test("punishment expiry missing null active and historical fields", async () => {
  const p = await player(120);
  const past = new Date("2000-01-01");
  const future = new Date("2099-01-01");
  const create = (expiry?: Date | null) =>
    db.playerPunishment.create({
      data: {
        playerId: p.id,
        reasons: ["Synthetic reason"],
        strikeCount: 1,
        punishmentDates: [past],
        ...(expiry !== undefined ? { punishmentExpiry: expiry } : {}),
      },
    });
  const expired = await create(past);
  const explicit = await create(null);
  const missing = await create();
  const active = await create(future);
  await db.$runCommandRaw({
    update: "PlayerPunishment",
    updates: [
      { q: { _id: missing.id }, u: { $unset: { punishmentExpiry: "" } } },
    ],
  });
  check(
    await PrismaUtils.registrationPunishmentError(p.id),
    "Active ban blocks registration"
  );
  equal(
    await PrismaUtils.updatePunishmentsForExpiry(),
    1,
    "Only expired row updated"
  );
  const rows = await db.playerPunishment.findMany({
    where: { playerId: p.id },
  });
  equal(
    rows.find((r) => r.id === active.id)?.punishmentExpiry?.toISOString(),
    future.toISOString(),
    "Active expiry untouched"
  );
  equal(
    rows.find((r) => r.id === expired.id)?.punishmentExpiry,
    null,
    "Expired cleared"
  );
  equal(
    rows.find((r) => r.id === explicit.id)?.punishmentExpiry,
    null,
    "Explicit null untouched"
  );
  equal(
    await db.playerPunishment.count({
      where: { id: missing.id, punishmentExpiry: { isSet: false } },
    }),
    1,
    "Legacy field remains missing"
  );
  check(
    rows.every(
      (r) =>
        r.strikeCount === 1 &&
        r.reasons.length === 1 &&
        r.punishmentDates.length === 1
    ),
    "History preserved"
  );
  await db.playerPunishment.update({
    where: { id: active.id },
    data: { punishmentExpiry: null },
  });
  equal(
    await PrismaUtils.registrationPunishmentError(p.id),
    undefined,
    "Inactive rows allow registration"
  );
});

test("punishment concurrent command additions and lock release", async () => {
  const p = await player(121);
  const cmd = new PunishCommand();
  const old = PermissionsUtil.hasRole;
  PermissionsUtil.hasRole = () => true;
  const run = (reason: string) =>
    cmd.execute({
      guild: { members: { cache: new Map() } },
      user: { id: "organiser" },
      options: {
        getSubcommand: () => "add",
        getString: (key: string) =>
          ({ player: p.discordSnowflake, reason, duration: "1d" })[
            key as "player" | "reason" | "duration"
          ],
      },
      deferReply: async () => {},
      editReply: async () => {},
    } as any);
  try {
    await Promise.all([run("first"), run("second"), run("third")]);
    const rows = await db.playerPunishment.findMany({
      where: { playerId: p.id },
    });
    equal(rows.length, 1, "Single punishment row");
    equal(rows[0].strikeCount, 3, "Atomic increments");
    equal(
      [...rows[0].reasons].sort(),
      ["first", "second", "third"],
      "All reasons retained"
    );
    equal(rows[0].punishmentDates.length, 3, "All dates retained");
    const hold = barrier(),
      entered = barrier();
    const locked = PrismaUtils.withPunishmentAdmission(p.id, async () => {
      entered.release();
      await hold.promise;
      throw new Error("Injected operation failure");
    });
    await entered.promise;
    const queued = PrismaUtils.withPunishmentAdmission(p.id, async () =>
      db.playerPunishment.count({ where: { playerId: p.id } })
    );
    try {
      equal(
        await PrismaUtils.withPunishmentAdmission("unrelated", async () => 7),
        7,
        "Unrelated lock independent"
      );
    } finally {
      hold.release();
    }
    await rejects(locked, /Injected/);
    equal(await queued, 1, "Same-player queue releases after failure");
  } finally {
    PermissionsUtil.hasRole = old;
  }
});
