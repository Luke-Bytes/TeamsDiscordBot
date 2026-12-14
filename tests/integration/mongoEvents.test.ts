import {
  db,
  test,
  identityMaintenanceTest,
  check,
  equal,
  player,
  uuid,
  mockMinecraft,
  restoreMinecraft,
  rejects,
  barrier,
} from "./mongoFixtures";
import { eventService as events } from "../../src/logic/EventService";
import {
  EVENT_DRAFT_DISCLOSURE_VERSION,
  hasCurrentEventDraftDisclosure,
} from "../../src/logic/EventDraftDisclosure";
import { updatePlayerIdentityAndEventSignups } from "../../src/logic/EventIdentitySync";
import { assertUUIDOwner } from "../../src/logic/EventIdentityRefresh";
import {
  syncEventDiscord,
  syncReturningEventMember,
} from "../../src/logic/EventDiscordSync";
import { ConfigManager } from "../../src/ConfigManager";

const input = {
  title: "Integration Cup",
  description: "Synthetic event",
  terms: "Agree",
};
const form = (revision: number) => ({
  answers: {},
  formRevision: revision,
  acceptedTerms: true,
});

test("event capacity concurrency promotion editing and guild isolation", async () => {
  const guild = "integration-guild-1";
  const other = "integration-guild-2";
  const a = await player(201),
    b = await player(202);
  const event = await events.create(guild, a.discordSnowflake, {
    ...input,
    capacity: 1,
  });
  await events.open(guild, event.id);
  const opened = await events.get(guild, event.id);
  const app = form(opened.formRevision);
  await rejects(
    events.signup(guild, event.id, a.discordSnowflake, {
      ...app,
      formRevision: -1,
    }),
    /current form/
  );
  equal(
    await db.eventSignup.count({ where: { eventId: event.id } }),
    0,
    "Stale form created no signup"
  );
  const results = await Promise.all(
    [a, b].map((p) => events.signup(guild, event.id, p.discordSnowflake, app))
  );
  equal(
    results.map((r) => r.status).sort(),
    ["CONFIRMED", "RESERVE"],
    "Exactly one confirmed place"
  );
  const confirmed = results.find((r) => r.status === "CONFIRMED")!;
  const reserve = results.find((r) => r.status === "RESERVE")!;
  await rejects(events.get(other, event.id));
  const edited = await events.signup(guild, event.id, confirmed.discordUserId, {
    ...app,
    editing: true,
    expectedSignupUpdatedAt: confirmed.updatedAt,
  });
  equal(edited.id, confirmed.id, "Edit reuses signup");
  check(
    !hasCurrentEventDraftDisclosure(edited),
    "Legacy edit does not grant disclosure acceptance"
  );
  check(
    !hasCurrentEventDraftDisclosure(reserve),
    "Legacy signup is unacknowledged"
  );
  await rejects(
    events.signup(guild, event.id, confirmed.discordUserId, {
      ...app,
      formRevision: -1,
      draftDisclosureVersion: EVENT_DRAFT_DISCLOSURE_VERSION,
    }),
    /current form/
  );
  await rejects(
    events.signup(guild, event.id, confirmed.discordUserId, {
      ...app,
      editing: true,
      expectedSignupUpdatedAt: edited.updatedAt,
      draftDisclosureVersion: EVENT_DRAFT_DISCLOSURE_VERSION + 1,
    }),
    /current event draft disclosure/
  );
  const acknowledged = await events.signup(
    guild,
    event.id,
    confirmed.discordUserId,
    {
      ...app,
      editing: true,
      expectedSignupUpdatedAt: edited.updatedAt,
      draftDisclosureVersion: EVENT_DRAFT_DISCLOSURE_VERSION,
    }
  );
  check(
    hasCurrentEventDraftDisclosure(acknowledged),
    "Explicit update persists current acknowledgement"
  );
  const saved = await db.eventSignup.findUniqueOrThrow({
    where: { id: confirmed.id },
  });
  check(hasCurrentEventDraftDisclosure(saved), "Acknowledgement committed");
  const legacyReplacement = await events.signup(
    guild,
    event.id,
    confirmed.discordUserId,
    {
      ...app,
      editing: true,
      expectedSignupUpdatedAt: saved.updatedAt,
    }
  );
  check(
    !hasCurrentEventDraftDisclosure(legacyReplacement),
    "Replacing answers without notice fails closed"
  );
  await rejects(
    events.signup(guild, event.id, confirmed.discordUserId, {
      ...app,
      editing: true,
      expectedSignupUpdatedAt: new Date(0),
    }),
    /changed while editing/
  );
  await events.close(guild, event.id);
  await events.withdraw(guild, event.id, confirmed.discordUserId);
  const promoted = await db.eventSignup.findUniqueOrThrow({
    where: { id: reserve.id },
  });
  equal(promoted.status, "CONFIRMED", "Reserve promoted even after closure");
  check(
    !promoted.promotionPending &&
      !promoted.promotionToken &&
      promoted.roleSyncToken !== reserve.roleSyncToken,
    "Only versioned role work persisted"
  );
  await events.finish(guild, event.id);
  await rejects(events.withdraw(guild, event.id, reserve.discordUserId));
  equal(
    await db.eventSignup.count({ where: { eventId: event.id } }),
    2,
    "Finished event retains history"
  );
  equal(
    await db.eventSignup.count({
      where: { eventId: event.id, promotionPending: true },
    }),
    0,
    "Finish leaves notifications disabled"
  );
});

test("manual reserve promotion expands finite capacity atomically and first-time event signup links Minecraft identity", async () => {
  const guild = "manual-promotion-integration";
  const linked = await player(241);
  const blank = await player(242, false);
  const newcomer = "100000000000000243";
  mockMinecraft([
    [242, "EventBlank"],
    [243, "EventNew"],
    [244, "EventLegacy"],
  ]);
  try {
    const event = await events.create(guild, linked.discordSnowflake, {
      ...input,
      capacity: 1,
    });
    await events.open(guild, event.id);
    const app = form(event.formRevision);
    await events.signup(guild, event.id, linked.discordSnowflake, app);
    await rejects(events.identity(newcomer), /Minecraft account linked yet/);
    const identity = await events.identity(newcomer, "EventNew");
    equal(
      await db.player.findUnique({ where: { discordSnowflake: newcomer } }),
      null,
      "Opening an event form does not create an identity"
    );
    const reserves = await Promise.all([
      events.signup(guild, event.id, blank.discordSnowflake, {
        ...app,
        minecraftUsername: "EventBlank",
        expectedMinecraftUUID: uuid(242),
      }),
      events.signup(guild, event.id, newcomer, {
        ...app,
        minecraftUsername: identity.username,
        expectedMinecraftUUID: identity.uuid,
      }),
    ]);
    equal(
      reserves.map((row) => row.status),
      ["RESERVE", "RESERVE"],
      "Both new applicants start as reserves"
    );
    const profile = await db.player.findUniqueOrThrow({
      where: { discordSnowflake: newcomer },
    });
    equal(
      profile.primaryMinecraftAccount,
      uuid(243),
      "New Player identity committed with application"
    );
    equal(profile.latestIGN, "EventNew", "Verified IGN saved");
    const linkedBlank = await db.player.findUniqueOrThrow({
      where: { discordSnowflake: blank.discordSnowflake },
    });
    equal(
      linkedBlank.primaryMinecraftAccount,
      uuid(242),
      "Existing unlinked profile updated"
    );
    await rejects(
      events.identity("100000000000000999", "EventNew"),
      /already linked/
    );
    await events.close(guild, event.id);
    const promoted = await Promise.all(
      reserves.map((row) =>
        events.promoteReserve(guild, event.id, row.discordUserId)
      )
    );
    equal(
      promoted.map((row) => row.capacityIncreasedTo).sort(),
      [2, 3],
      "Concurrent promotions expand sequentially under the event lock"
    );
    equal(
      (await events.get(guild, event.id)).capacity,
      3,
      "No lost capacity update"
    );
    equal(
      await db.eventSignup.count({
        where: { eventId: event.id, status: "CONFIRMED" },
      }),
      3,
      "Every selected player confirmed"
    );
    await rejects(
      events.promoteReserve(guild, event.id, newcomer),
      /reserve sign-up/
    );
    equal(
      (await events.get(guild, event.id)).capacity,
      3,
      "Repeat promotion cannot increase capacity"
    );
    await db.standaloneEvent.update({
      where: { id: event.id },
      data: { capacity: 0 },
    });
    const legacy = await events.signup(guild, event.id, "100000000000000244", {
      ...app,
      minecraftUsername: "EventLegacy",
    });
    equal(
      legacy.status,
      "RESERVE",
      "Closed legacy unlimited event queues reserve"
    );
    const last = await events.promoteReserve(
      guild,
      event.id,
      legacy.discordUserId
    );
    equal(
      last.capacityIncreasedTo,
      null,
      "Unlimited promotion never increases a limit"
    );
    equal(
      (await db.standaloneEvent.findUniqueOrThrow({ where: { id: event.id } }))
        .capacity,
      0,
      "Legacy zero is preserved as unlimited"
    );
  } finally {
    restoreMinecraft();
  }
});

identityMaintenanceTest(
  "raw identity ownership matches mixed-case legacy UUIDs with transactional string-ID exclusion",
  async () => {
    const account = "ab12".repeat(8);
    const owner = await db.player.create({
      data: {
        discordSnowflake: "identity-raw-owner",
        primaryMinecraftAccount: account.toUpperCase(),
        latestIGN: "RawOwner",
        minecraftAccounts: [account, "RawOwner"],
      },
    });
    await db.$transaction((tx) => assertUUIDOwner(tx, account, owner.id));
    await rejects(
      db.$transaction(async (tx) => {
        await tx.player.create({
          data: {
            discordSnowflake: "identity-raw-conflict",
            minecraftAccounts: ["RawOwner", "aB12".repeat(8)],
          },
        });
        await assertUUIDOwner(tx, account, owner.id);
      }),
      /already linked/
    );
    equal(
      await db.player.count({
        where: { discordSnowflake: "identity-raw-conflict" },
      }),
      0,
      "Conflicting transaction rolled back"
    );
    await db.player.create({
      data: {
        discordSnowflake: "identity-raw-name-only",
        minecraftAccounts: ["RawOwner"],
      },
    });
    await db.$transaction((tx) => assertUUIDOwner(tx, account, owner.id));
    await db.player.create({
      data: {
        discordSnowflake: "identity-raw-legacy",
        minecraftAccounts: ["aB12".repeat(8)],
      },
    });
    await rejects(
      db.$transaction((tx) => assertUUIDOwner(tx, account, owner.id)),
      /already linked/
    );
  }
);

test("event identity mutation atomically updates active applications and rejects owners", async () => {
  const p = await player(210),
    other = await player(211);
  const active = await events.create(
    "identity-active",
    p.discordSnowflake,
    input
  );
  const history = await events.create(
    "identity-history",
    p.discordSnowflake,
    input
  );
  for (const event of [active, history]) {
    await events.open(event.guildId, event.id);
    await events.signup(
      event.guildId,
      event.id,
      p.discordSnowflake,
      form((await events.get(event.guildId, event.id)).formRevision)
    );
  }
  await events.finish(history.guildId, history.id);
  mockMinecraft([
    [211, "Player211"],
    [212, "Renamed210"],
  ]);
  try {
    await rejects(
      updatePlayerIdentityAndEventSignups(p, uuid(210), uuid(211), "Player211"),
      /already linked/
    );
    equal(
      (await db.player.findUniqueOrThrow({ where: { id: p.id } }))
        .primaryMinecraftAccount,
      uuid(210),
      "Owner conflict preserves player"
    );
    equal(
      (
        await updatePlayerIdentityAndEventSignups(
          p,
          uuid(210),
          uuid(212),
          "Renamed210"
        )
      ).count,
      1,
      "Identity changed"
    );
    const rows = await db.eventSignup.findMany({
      where: { discordUserId: p.discordSnowflake },
    });
    equal(
      rows.find((r) => r.eventId === active.id)?.minecraftUUID,
      uuid(212),
      "Active signup updated"
    );
    equal(
      rows.find((r) => r.eventId === active.id)?.minecraftUsername,
      "Renamed210",
      "Active name updated"
    );
    equal(
      rows.find((r) => r.eventId === history.id)?.minecraftUUID,
      uuid(210),
      "History retains prior UUID"
    );
    equal(
      (
        await updatePlayerIdentityAndEventSignups(
          p,
          uuid(210),
          uuid(213),
          "Stale210"
        )
      ).count,
      0,
      "Stale mutation rejected"
    );

    await rejects(
      events.identity(p.discordSnowflake, "Player211"),
      /different linked/
    );
    const stranger = "100000000000000299";
    await rejects(events.identity(stranger, "Player211"), /already linked/);
    equal(
      (await db.player.findUniqueOrThrow({ where: { id: other.id } }))
        .latestIGN,
      "Player211",
      "Other player preserved"
    );
  } finally {
    restoreMinecraft();
  }
});

test("event Discord role version acknowledgement and retry", async () => {
  const guild = "role-guild";
  const p = await player(220);
  const event = await events.create(guild, p.discordSnowflake, input);
  await events.open(guild, event.id);
  const row = await events.signup(
    guild,
    event.id,
    p.discordSnowflake,
    form((await events.get(guild, event.id)).formRevision)
  );
  const config = ConfigManager.getConfig();
  const oldRole = config.roles.eventParticipantRole;
  config.roles.eventParticipantRole = "synthetic-role";
  const entered = barrier(),
    release = barrier();
  const effects: string[] = [];
  let first = true,
    fail = false;
  const client = {
    guilds: {
      fetch: async () => ({
        members: {
          fetch: async () => ({
            roles: {
              add: async () => {
                effects.push("add");
                if (first) {
                  first = false;
                  entered.release();
                  await release.promise;
                }
              },
              remove: async () => {
                effects.push("remove");
                if (fail) throw new Error("Synthetic Discord outage");
              },
            },
          }),
        },
      }),
    },
    users: {
      fetch: async () => ({
        send: async () => {
          effects.push("dm");
        },
      }),
    },
  } as any;
  try {
    const work = syncEventDiscord(client, guild);
    try {
      await Promise.race([
        entered.promise,
        work.then(() => {
          throw new Error("Role sync did not reach barrier");
        }),
      ]);
      await events.withdraw(guild, event.id, p.discordSnowflake);
    } finally {
      release.release();
      await work;
    }
    const changed = await db.eventSignup.findUniqueOrThrow({
      where: { id: row.id },
    });
    check(
      changed.roleSyncPending && changed.roleSyncToken !== row.roleSyncToken,
      "Old acknowledgement preserves new version"
    );
    fail = true;
    await syncEventDiscord(client, guild);
    check(
      (await db.eventSignup.findUniqueOrThrow({ where: { id: row.id } }))
        .roleSyncPending,
      "Failed role removal stays pending"
    );
    fail = false;
    await syncEventDiscord(client, guild);
    equal(
      (await db.eventSignup.findUniqueOrThrow({ where: { id: row.id } }))
        .roleSyncPending,
      false,
      "Retry acknowledged"
    );
    equal(effects, ["add", "remove", "remove"], "Exact Discord side effects");
    await syncEventDiscord(client, guild);
    equal(effects.length, 3, "Idle maintenance produces no Discord calls");
  } finally {
    config.roles.eventParticipantRole = oldRole;
  }
});

test("event unlimited deadline legacy role reconciliation returning member and replacement", async () => {
  const guild = "unlimited-guild";
  const a = await player(230),
    b = await player(231);
  const event = await events.create(guild, a.discordSnowflake, {
    ...input,
    capacity: null,
    signupDeadline: new Date("2000-01-01"),
  });
  await events.open(guild, event.id);
  const app = form((await events.get(guild, event.id)).formRevision);
  const reserves = await Promise.all(
    [a, b].map((p) => events.signup(guild, event.id, p.discordSnowflake, app))
  );
  check(
    reserves.every((r) => r.status === "RESERVE"),
    "Deadline creates reserves even without capacity"
  );
  const before = await events.get(guild, event.id);
  await events.reconcile(guild);
  equal(
    (await events.get(guild, event.id)).revision,
    before.revision,
    "Idle deadline maintenance writes no revision"
  );
  await events.update(guild, event.id, {
    signupDeadline: new Date("2099-01-01"),
  });
  await events.reconcile(guild);
  equal(
    await db.eventSignup.count({
      where: { eventId: event.id, status: "CONFIRMED" },
    }),
    2,
    "Unlimited reopening promotes all"
  );
  // Legacy role tokens may be missing/null, and obsolete promotion work may exist.
  await db.$runCommandRaw({
    update: "EventSignup",
    updates: [
      {
        q: { _id: reserves[0].id },
        u: {
          $unset: { roleSyncToken: "", promotionToken: "" },
          $set: { promotionPending: true },
        },
      },
      {
        q: { _id: reserves[1].id },
        u: {
          $set: {
            roleSyncToken: null,
            promotionToken: null,
            promotionPending: true,
          },
        },
      },
    ],
  });
  const config = ConfigManager.getConfig();
  const oldRole = config.roles.eventParticipantRole;
  config.roles.eventParticipantRole = "synthetic-role";
  const effects: string[] = [];
  const client = {
    guilds: {
      fetch: async () => ({
        members: {
          fetch: async ({ user }: { user: string }) => ({
            roles: {
              add: async () => {
                effects.push("add:" + user);
              },
              remove: async () => {
                effects.push("remove:" + user);
              },
            },
          }),
        },
      }),
    },
    users: {
      fetch: async (user: string) => ({
        send: async () => {
          effects.push("dm:" + user);
        },
      }),
    },
  } as any;
  try {
    await syncEventDiscord(client, guild);
    equal(
      await db.eventSignup.count({
        where: { eventId: event.id, roleSyncPending: true },
      }),
      0,
      "Missing and null role tokens acknowledged"
    );
    await syncEventDiscord(client, guild);
    equal(
      effects.filter((e) => e.startsWith("dm:")).length,
      0,
      "Legacy pending notifications are never delivered or retried"
    );
    await syncReturningEventMember(client, guild, b.discordSnowflake);
    equal(
      effects.filter((e) => e === "add:" + b.discordSnowflake).length,
      2,
      "Returning member role restored"
    );
    await events.finish(guild, event.id);
    const replacement = await events.create(guild, a.discordSnowflake, input);
    await events.open(guild, replacement.id);
    await rejects(events.signup(guild, event.id, a.discordSnowflake, app));
    await syncEventDiscord(client, guild);
    equal(
      effects.filter((e) => e.startsWith("remove:")).length,
      2,
      "Historical roles removed after replacement"
    );
    equal(
      await db.eventSignup.count({ where: { eventId: event.id } }),
      2,
      "Historical signups preserved"
    );
  } finally {
    config.roles.eventParticipantRole = oldRole;
  }
});
