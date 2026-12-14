import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import { EventService } from "../../src/logic/EventService";
import {
  EVENT_DRAFT_DISCLOSURE_VERSION,
  hasCurrentEventDraftDisclosure,
} from "../../src/logic/EventDraftDisclosure";
import { updatePlayerIdentityAndEventSignups } from "../../src/logic/EventIdentitySync";
import { MojangAPI } from "../../src/api/MojangAPI";
import { prismaClient } from "../../src/database/prismaClient";
import {
  applyEventIdentityRepair,
  parseIdentityRepairArgs,
  planEventIdentityRepair,
} from "../../src/logic/EventIdentityRepair";
import {
  sameRosterIdentity,
  rosterAvailability,
} from "../../src/logic/EventGameRosterState";

import {
  bulkIGNRefreshOptions,
  bulkRefreshIGNs,
} from "../../src/logic/BulkIGNRefresh";

const primary = "a".repeat(32);
const replacement = "b".repeat(32);

test("event rosters use the linked identity for active applications but retain finished and withdrawn snapshots", async () => {
  const event = { id: "event", guildId: "guild", state: "OPEN" };
  const rows = [
    {
      id: "current",
      discordUserId: "user",
      status: "CONFIRMED",
      minecraftUUID: primary,
      minecraftUsername: "BeforeUpdate",
    },
    {
      id: "reserve",
      discordUserId: "user2",
      status: "RESERVE",
      minecraftUUID: primary,
      minecraftUsername: "BeforeReserveUpdate",
    },
    {
      id: "withdrawn",
      discordUserId: "user",
      status: "WITHDRAWN",
      minecraftUUID: primary,
      minecraftUsername: "WithdrawnName",
    },
  ] as any[];
  let playerQueries = 0;
  const db: any = {
    standaloneEvent: {
      findFirst: async () => event,
    },
    eventSignup: {
      findMany: async () => rows.map((row) => ({ ...row })),
    },
    player: {
      findMany: async ({ where }: any) => {
        playerQueries++;
        assert(
          where.discordSnowflake.in.includes("user"),
          "looks up linked Discord identities"
        );
        return [
          {
            discordSnowflake: "user",
            primaryMinecraftAccount: replacement,
            latestIGN: "CurrentName",
          },
          {
            discordSnowflake: "user2",
            primaryMinecraftAccount: primary,
            latestIGN: "ReserveName",
          },
        ];
      },
    },
  };
  const service = new EventService(db);
  const live = await service.roster("guild", "event");
  assertEqual(
    live[0].minecraftUUID,
    replacement,
    "active roster sees new UUID"
  );
  assertEqual(
    live[0].minecraftUsername,
    "CurrentName",
    "active roster sees new IGN"
  );
  assertEqual(
    live[1].minecraftUsername,
    "ReserveName",
    "reserves also see current IGN"
  );
  assertEqual(
    live[2].minecraftUsername,
    "WithdrawnName",
    "withdrawn history stays intact"
  );
  assertEqual(
    rows[0].minecraftUsername,
    "BeforeUpdate",
    "roster lookup does not rewrite snapshots"
  );

  event.state = "CLOSED";
  const closed = await service.roster("guild", "event");
  assertEqual(
    closed[0].minecraftUsername,
    "CurrentName",
    "closed current event still follows identity"
  );

  event.state = "FINISHED";
  const historical = await service.roster("guild", "event");
  assertEqual(
    historical[0].minecraftUsername,
    "BeforeUpdate",
    "finished history retains original IGN"
  );
  assertEqual(playerQueries, 2, "finished event does not query live identity");
});

test("event signup cannot roll a linked player's updated username back to a supplied old alias", async () => {
  const oldLookup = MojangAPI.usernameToUUID;
  (MojangAPI as any).usernameToUUID = async () => primary;
  const event = {
    id: "event",
    guildId: "guild",
    state: "OPEN",
    revision: 0,
    formRevision: 0,
    capacity: null,
    signupDeadline: null,
    questions: [],
  };
  const linked = {
    discordSnowflake: "user",
    primaryMinecraftAccount: primary,
    latestIGN: "CurrentName",
    minecraftAccounts: ["BeforeUpdate"],
  };
  let changedPlayer = 0;
  let signup: any;
  const db: any = {
    player: {
      findUnique: async () => linked,
      findFirst: async () => null,
      upsert: async () => {
        changedPlayer++;
        throw new Error("must not write existing Player");
      },
    },
    standaloneEvent: {
      findFirst: async () => event,
      updateMany: async () => ({ count: 1 }),
    },
    eventGuildState: { findUnique: async () => ({ currentEventId: "event" }) },
    eventSignup: {
      findUnique: async () => null,
      findMany: async () => [],
      count: async () => 0,
      upsert: async ({ create }: any) => {
        signup = create;
        return create;
      },
    },
    $transaction: async (op: any) => op(db),
  };

  try {
    const service = new EventService(db);
    const result = await service.signup("guild", "event", "user", {
      answers: {},
      formRevision: 0,
      acceptedTerms: true,
      minecraftUsername: "BeforeUpdate",
    });
    assertEqual(
      result.minecraftUsername,
      "CurrentName",
      "signup uses canonical linked IGN"
    );
    assertEqual(signup.minecraftUUID, primary, "signup uses linked UUID");
    assertEqual(linked.latestIGN, "CurrentName", "player stays canonical");
    assertEqual(
      changedPlayer,
      0,
      "event signup never updates existing linked player"
    );
  } finally {
    (MojangAPI as any).usernameToUUID = oldLookup;
  }
});

test("event service persists disclosure only for explicitly acknowledged submissions", async () => {
  const event = {
    id: "event",
    guildId: "guild",
    state: "OPEN",
    revision: 0,
    formRevision: 2,
    capacity: null,
    signupDeadline: null,
    questions: [],
  };
  const linked = { primaryMinecraftAccount: primary, latestIGN: "CurrentName" };
  let stored: any;
  let writes = 0;
  const db: any = {
    player: { findUnique: async () => linked, findFirst: async () => null },
    standaloneEvent: {
      findFirst: async () => event,
      updateMany: async () => ({ count: 1 }),
    },
    eventGuildState: { findUnique: async () => ({ currentEventId: "event" }) },
    eventSignup: {
      findUnique: async () => stored,
      findMany: async () => [],
      count: async () => 0,
      upsert: async ({ create, update }: any) => {
        stored = {
          ...(!stored ? create : { ...stored, ...update }),
          id: "signup",
          updatedAt: new Date(++writes),
        };
        return stored;
      },
    },
    $transaction: async (op: any) => op(db),
  };
  const service = new EventService(db);
  const app = { answers: {}, formRevision: 2, acceptedTerms: true };
  await service.signup("guild", "event", "user", app);
  assert(
    !hasCurrentEventDraftDisclosure(stored),
    "Legacy caller does not grant consent"
  );
  // Simulate an application written before the optional field existed.
  delete stored.draftDisclosureVersion;
  const edit = {
    ...app,
    editing: true,
    expectedSignupUpdatedAt: stored.updatedAt,
  };
  for (const [invalid, expected] of [
    [{ ...edit, acceptedTerms: false }, "current form"],
    [{ ...edit, formRevision: 1 }, "current form"],
    [
      { ...edit, expectedSignupUpdatedAt: new Date(0) },
      "changed while editing",
    ],
    [
      { ...edit, draftDisclosureVersion: 999 },
      "current event draft disclosure",
    ],
  ] as const) {
    let rejected = false;
    try {
      await service.signup("guild", "event", "user", {
        draftDisclosureVersion: EVENT_DRAFT_DISCLOSURE_VERSION,
        ...invalid,
      });
    } catch (error) {
      rejected = String(error).includes(expected);
    }
    assert(rejected, "Invalid form cannot acknowledge disclosure");
  }
  assertEqual(writes, 1, "Invalid reviews never update signup");
  assert(
    !hasCurrentEventDraftDisclosure(stored),
    "Historical missing field remains unacknowledged"
  );
  await service.signup("guild", "event", "user", {
    ...edit,
    draftDisclosureVersion: EVENT_DRAFT_DISCLOSURE_VERSION,
  });
  assert(
    hasCurrentEventDraftDisclosure(stored),
    "Accepted current version persisted"
  );
  const newEdit = { ...edit, expectedSignupUpdatedAt: stored.updatedAt };
  await service.signup("guild", "event", "user", newEdit);
  assert(
    !hasCurrentEventDraftDisclosure(stored),
    "Unacknowledged replacement clears old consent"
  );
  stored = undefined;
  await service.signup("guild", "event", "user", {
    ...app,
    draftDisclosureVersion: EVENT_DRAFT_DISCLOSURE_VERSION,
  });
  assert(
    hasCurrentEventDraftDisclosure(stored),
    "New signup can explicitly acknowledge disclosure"
  );
});

test("unlinked event form requires fresh verification and cannot silently switch UUID", async () => {
  const original = MojangAPI.usernameToUUID;
  let resolved: string | null = primary;
  let transactions = 0;
  const db: any = {
    player: { findUnique: async () => null, findFirst: async () => null },
    $transaction: async () => {
      transactions++;
      throw new Error("unexpected write");
    },
  };
  try {
    MojangAPI.usernameToUUID = async (_name, fresh) => {
      assert(fresh === true, "always verify current name ownership");
      return resolved;
    };
    const service = new EventService(db);
    const verified = await service.identity("user", "OriginalName");
    const application = {
      answers: {},
      formRevision: 0,
      acceptedTerms: true,
      minecraftUsername: verified.username,
      expectedMinecraftUUID: verified.uuid,
    };
    for (const [next, message] of [
      [null, "Could not verify"],
      [replacement, "account changed"],
    ] as const) {
      resolved = next;
      let rejected = false;
      try {
        await service.signup("guild", "event", "user", application);
      } catch (error) {
        rejected = String(error).includes(message);
      }
      assert(rejected, "invalid identity evidence prevents submission");
    }
    assertEqual(transactions, 0, "verification failure never reaches writes");
  } finally {
    MojangAPI.usernameToUUID = original;
  }
});

test("an event form started before an account switch cannot overwrite the new linked account", async () => {
  let reads = 0;
  let signups = 0;
  const db: any = {
    player: {
      findUnique: async () => ({
        primaryMinecraftAccount: reads++ === 0 ? primary : replacement,
        latestIGN: reads === 1 ? "BeforeUpdate" : "CurrentName",
      }),
      findFirst: async () => null,
      upsert: async () => {
        throw new Error("must not update player");
      },
    },
    standaloneEvent: {
      findFirst: async () => ({
        id: "event",
        guildId: "guild",
        state: "OPEN",
        revision: 0,
        formRevision: 0,
        questions: [],
      }),
      updateMany: async () => ({ count: 1 }),
    },
    eventGuildState: { findUnique: async () => ({ currentEventId: "event" }) },
    eventSignup: {
      upsert: async () => {
        signups++;
      },
    },
    $transaction: async (op: any) => op(db),
  };
  let rejected = false;
  try {
    await new EventService(db).signup("guild", "event", "user", {
      answers: {},
      formRevision: 0,
      acceptedTerms: true,
      minecraftUsername: "BeforeUpdate",
    });
  } catch (error) {
    rejected = String(error).includes("linked Minecraft account changed");
  }
  assert(rejected, "stale account changes force a fresh form");
  assertEqual(signups, 0, "stale form cannot create or edit a signup");
});

test("username identity mutation updates live signups atomically and preserves history", async () => {
  const db = prismaClient as any;
  const originalTransaction = db.$transaction;
  const player = {
    id: "player",
    discordSnowflake: "user",
    primaryMinecraftAccount: primary,
    latestIGN: "BeforeUpdate",
  };
  const rows = [
    {
      discordUserId: "user",
      eventId: "open",
      state: "OPEN",
      status: "CONFIRMED",
      minecraftUsername: "BeforeUpdate",
      minecraftUUID: primary,
    },
    {
      discordUserId: "user",
      eventId: "closed",
      state: "CLOSED",
      status: "RESERVE",
      minecraftUsername: "BeforeUpdate",
      minecraftUUID: primary,
    },
    {
      discordUserId: "user",
      eventId: "finished",
      state: "FINISHED",
      status: "CONFIRMED",
      minecraftUsername: "Historical",
      minecraftUUID: primary,
    },
    {
      discordUserId: "user",
      eventId: "open",
      state: "OPEN",
      status: "WITHDRAWN",
      minecraftUsername: "Withdrawn",
      minecraftUUID: primary,
    },
    {
      discordUserId: "other",
      eventId: "open",
      state: "OPEN",
      status: "CONFIRMED",
      minecraftUsername: "Other",
      minecraftUUID: primary,
    },
  ];
  let failSync = false;
  let conflictingOwner = false;
  db.$transaction = async (callback: any) => {
    // Commit only when every operation succeeds, matching Mongo transactions.
    const pendingPlayer = { ...player };
    const pendingRows = rows.map((row) => ({ ...row }));
    const tx = {
      player: {
        findFirst: async ({ where }: any) => {
          assertEqual(
            where.NOT.id,
            player.id,
            "Recheck excludes original owner"
          );
          assertEqual(
            where.OR[0].primaryMinecraftAccount.mode,
            "insensitive",
            "Recheck catches differently cased UUID ownership"
          );
          return conflictingOwner ? { id: "concurrent-owner" } : null;
        },
        updateMany: async ({ where, data }: any) => {
          if (
            where.id !== pendingPlayer.id ||
            where.primaryMinecraftAccount !==
              pendingPlayer.primaryMinecraftAccount ||
            where.latestIGN !== pendingPlayer.latestIGN
          )
            return { count: 0 };
          Object.assign(pendingPlayer, data);
          return { count: 1 };
        },
      },
      standaloneEvent: {
        findMany: async ({ where }: any) => {
          assertEqual(
            where.state.in.join(","),
            "OPEN,CLOSED",
            "only currently open or closed events are selected"
          );
          return [{ id: "open" }, { id: "closed" }];
        },
      },
      eventSignup: {
        updateMany: async ({ where, data }: any) => {
          assertEqual(
            where.discordUserId,
            "user",
            "scope by the player Discord ID"
          );
          assertEqual(
            where.status.in.join(","),
            "CONFIRMED,RESERVE",
            "only active applications"
          );
          assertEqual(
            where.eventId.in.join(","),
            "open,closed",
            "only live event IDs"
          );
          if (failSync) throw new Error("Event sync failed");
          let updated = 0;
          for (const row of pendingRows) {
            if (
              row.discordUserId === where.discordUserId &&
              where.status.in.includes(row.status) &&
              where.eventId.in.includes(row.eventId)
            ) {
              Object.assign(row, data);
              updated++;
            }
          }
          return { count: updated };
        },
      },
    };
    const result = await callback(tx);
    Object.assign(player, pendingPlayer);
    pendingRows.forEach((row, index) => Object.assign(rows[index], row));
    return result;
  };
  try {
    conflictingOwner = true;
    let conflictRejected = false;
    try {
      await updatePlayerIdentityAndEventSignups(
        player,
        primary,
        replacement,
        "CurrentName"
      );
    } catch (error) {
      conflictRejected = String(error).includes("already linked");
    }
    assert(
      conflictRejected,
      "Late ownership conflict rejects organiser identity mutation"
    );
    assertEqual(
      player.primaryMinecraftAccount,
      primary,
      "Conflicting claim cannot change canonical identity"
    );
    assertEqual(
      rows[0].minecraftUUID,
      primary,
      "Conflicting claim cannot change live signup"
    );
    conflictingOwner = false;
    failSync = true;
    let failed = false;
    try {
      await updatePlayerIdentityAndEventSignups(
        player,
        primary,
        replacement,
        "CurrentName"
      );
    } catch {
      failed = true;
    }
    assert(failed, "sync failure rejects the identity mutation");
    assertEqual(
      player.primaryMinecraftAccount,
      primary,
      "failed sync cannot commit player"
    );
    assertEqual(
      rows[0].minecraftUsername,
      "BeforeUpdate",
      "failed sync cannot commit signup"
    );

    failSync = false;
    const updated = await updatePlayerIdentityAndEventSignups(
      player,
      primary,
      replacement,
      "CurrentName"
    );
    assertEqual(updated.count, 1, "identity updated");
    assertEqual(
      player.primaryMinecraftAccount,
      replacement,
      "canonical UUID changed"
    );
    assertEqual(rows[0].minecraftUUID, replacement, "confirmed event synced");
    assertEqual(
      rows[1].minecraftUsername,
      "CurrentName",
      "reserve event synced"
    );
    assertEqual(
      rows[2].minecraftUsername,
      "Historical",
      "finished signup untouched"
    );
    assertEqual(
      rows[3].minecraftUsername,
      "Withdrawn",
      "withdrawn signup untouched"
    );
    assertEqual(
      rows[4].minecraftUsername,
      "Other",
      "other Discord member untouched"
    );

    const stale = await updatePlayerIdentityAndEventSignups(
      {
        ...player,
        primaryMinecraftAccount: primary,
        latestIGN: "BeforeUpdate",
      },
      primary,
      "c".repeat(32),
      "Stale"
    );
    assertEqual(stale.count, 0, "stale identity compare-and-swap fails");
    assertEqual(
      rows[0].minecraftUsername,
      "CurrentName",
      "stale update does not touch signups"
    );
  } finally {
    db.$transaction = originalTransaction;
  }
});

test("identity repair CLI requires exact target and reviewed plan for apply", () => {
  const args = [
    "--guild",
    "guild",
    "--event",
    "event",
    "--database",
    "a".repeat(64),
  ];
  assertEqual(parseIdentityRepairArgs(args).apply, false, "Dry-run by default");
  for (const invalid of [
    args.slice(0, 4),
    [...args, "--apply"],
    [...args, "--apply", "--plan", "b".repeat(64)],
    [
      ...args,
      "--verify",
      "--apply",
      "--maintenance-confirmed",
      "--plan",
      "b".repeat(64),
    ],
  ]) {
    let rejected = false;
    try {
      parseIdentityRepairArgs(invalid);
    } catch {
      rejected = true;
    }
    assert(rejected, "Unsafe invocation rejected");
  }
  assertEqual(
    parseIdentityRepairArgs([
      ...args,
      "--apply",
      "--maintenance-confirmed",
      "--plan",
      "b".repeat(64),
    ]).apply,
    true,
    "Explicit reviewed apply"
  );
});

test("repair preview never writes and only commits reviewed same-UUID corrections", async () => {
  const date = new Date("2026-01-01T00:00:00Z");
  const event = { id: "event", guildId: "guild", state: "OPEN", revision: 1 };
  const player = {
    id: "player",
    discordSnowflake: "member",
    primaryMinecraftAccount: primary,
    latestIGN: "OldName",
    minecraftAccounts: ["OldName"],
  };
  const other = {
    id: "other",
    discordSnowflake: "other",
    primaryMinecraftAccount: replacement,
    latestIGN: "OtherName",
    minecraftAccounts: ["OtherName"],
  };
  const signup = {
    id: "signup",
    eventId: "event",
    discordUserId: "member",
    status: "CONFIRMED",
    minecraftUUID: primary,
    minecraftUsername: "OldName",
    updatedAt: date,
    queuedAt: date,
    answers: { private: "not printed" },
  };
  const historical = {
    ...signup,
    id: "historical",
    discordUserId: "former",
    status: "WITHDRAWN",
  };
  let writes = 0;
  let transactions = 0;
  let recovery = false;
  const db: any = {
    player: {
      findMany: async () => structuredClone([player, other]),
      findUnique: async () => structuredClone(player),
      findRaw: async () => [],
      updateMany: async ({ data }: any) => {
        writes++;
        Object.assign(player, data);
        return { count: 1 };
      },
    },
    standaloneEvent: {
      findFirst: async ({ where }: any) =>
        where.guildId === event.guildId && where.id === event.id
          ? structuredClone(event)
          : null,
      findMany: async () => [structuredClone(event)],
    },
    eventSignup: {
      findMany: async ({ where }: any) =>
        structuredClone(
          where.discordUserId
            ? [signup].filter((s) => s.discordUserId === where.discordUserId)
            : [signup, historical]
        ),
      updateMany: async ({ data }: any) => {
        writes++;
        Object.assign(signup, data);
        return { count: 1 };
      },
    },
    eventTeamMembership: { findMany: async () => [] },
    eventTeam: { findMany: async () => [] },
    eventDraft: { findMany: async () => [] },
    eventGame: {
      count: async () => (recovery ? 1 : 0),
      findMany: async () => [],
    },
    eventGuildState: { findMany: async () => [] },
    $transaction: async (work: any) => {
      transactions++;
      return work(db);
    },
  };
  const target = { guildId: "guild", eventId: "event", database: "offline" };
  const lookup = async () => "NewName";
  const preview = await planEventIdentityRepair(target, db, lookup);
  assert(writes === 0 && transactions === 0, "Preview is strictly read-only");
  assertEqual(
    preview.entries[0].classification,
    "repair",
    "Same UUID name correction"
  );
  assertEqual(preview.historicalExcluded, 1, "Withdrawn application excluded");
  assert(
    !JSON.stringify(preview).includes("not printed"),
    "Private answer absent from preview"
  );
  signup.minecraftUsername = "Different";
  let stale = false;
  try {
    await applyEventIdentityRepair(
      target,
      preview.fingerprint,
      () => {},
      db,
      lookup
    );
  } catch {
    stale = true;
  }
  assert(stale && writes === 0, "Stale reviewed plan cannot write");
  const reviewed = await planEventIdentityRepair(target, db, lookup);
  const result = await applyEventIdentityRepair(
    target,
    reviewed.fingerprint,
    () => {},
    db,
    lookup
  );
  assertEqual(result.failed, 0, "Repair completed");
  assert(result.protectedUnchanged, "Protected evidence unchanged");
  assertEqual(
    [
      player.latestIGN,
      signup.minecraftUsername,
      historical.minecraftUsername,
    ].join(","),
    "NewName,NewName,OldName",
    "Current identity only"
  );
  assertEqual(
    signup.updatedAt.getTime(),
    date.getTime(),
    "Form edit timestamp preserved"
  );
  assertEqual(
    player.minecraftAccounts.join(","),
    "OldName,NewName",
    "Verified name appended once"
  );
  assertEqual(
    result.unresolved.length,
    0,
    "No redundant repair after application"
  );
  const next = await planEventIdentityRepair(target, db, lookup);
  await applyEventIdentityRepair(
    target,
    next.fingerprint,
    () => {},
    db,
    lookup
  );
  assertEqual(writes, 2, "Repeat has no writes");
  other.minecraftAccounts.push(primary.toUpperCase());
  assertEqual(
    (await planEventIdentityRepair(target, db, lookup)).entries[0]
      .classification,
    "ownership-conflict",
    "External legacy UUID claim blocks repair"
  );
  recovery = true;
  let blocked = false;
  try {
    await planEventIdentityRepair(target, db, lookup);
  } catch {
    blocked = true;
  }
  assert(blocked, "CLOSING or uncertain delivery blocks repair");
});

test("global IGN maintenance previews and applies only verified same-account names", async () => {
  const url = "mongodb+srv://test:secret@example.invalid/synthetic";
  const previewOptions = bulkIGNRefreshOptions([], url);
  assert(!previewOptions.apply, "Preview is read-only by default");
  assert(
    !JSON.stringify(previewOptions).includes("secret"),
    "No database credentials in options"
  );
  for (const args of [
    ["--apply"],
    ["--apply", "--maintenance-confirmed", "--database", "wrong"],
  ]) {
    let rejected = false;
    try {
      bulkIGNRefreshOptions(args, url);
    } catch {
      rejected = true;
    }
    assert(rejected, "Unsafe apply rejected");
  }
  assert(
    bulkIGNRefreshOptions(
      [
        "--apply",
        "--maintenance-confirmed",
        "--database",
        previewOptions.database,
      ],
      url
    ).apply,
    "Confirmed target accepted"
  );

  const linked = {
    id: "a",
    discordSnowflake: "member",
    primaryMinecraftAccount: primary,
    latestIGN: "OldName",
    minecraftAccounts: ["OldName"],
  };
  const blank = {
    id: "b",
    discordSnowflake: "blank",
    primaryMinecraftAccount: null,
    latestIGN: null,
    minecraftAccounts: [],
  };
  const invalid = { ...blank, id: "c", primaryMinecraftAccount: "LegacyName" };
  const unavailable = {
    ...linked,
    id: "d",
    primaryMinecraftAccount: replacement,
  };
  const players = [linked, blank, invalid, unavailable];
  const updatedAt = new Date("2026-01-01T00:00:00Z");
  const signup = {
    id: "signup",
    eventId: "event",
    status: "CONFIRMED",
    minecraftUUID: primary,
    minecraftUsername: "OldName",
    updatedAt,
  };
  let writes = 0;
  let transactions = 0;
  let conflict = false;
  let recovering = false;
  let stale = false;
  const db: any = {
    player: {
      findMany: async ({ where }: any) =>
        structuredClone(players.filter((p) => !where.id || p.id > where.id.gt)),
      findUnique: async ({ where }: any) =>
        structuredClone(players.find((p) => p.id === where.id)),
      findRaw: async () => (conflict ? [{ _id: "other" }] : []),
      updateMany: async ({ data }: any) => {
        writes++;
        Object.assign(linked, data);
        return { count: 1 };
      },
    },
    eventSignup: {
      findMany: async () => [structuredClone(signup)],
      updateMany: async ({ data }: any) => {
        writes++;
        Object.assign(signup, data);
        return { count: 1 };
      },
    },
    standaloneEvent: {
      findMany: async () => [{ id: "event", guildId: "guild", revision: 1 }],
    },
    eventGame: { count: async () => (recovering ? 1 : 0) },
    $transaction: async (work: any) => {
      transactions++;
      if (stale) linked.latestIGN = "Concurrent";
      return work(db);
    },
  };
  const run = (apply: boolean) =>
    bulkRefreshIGNs(
      db,
      apply,
      () => {},
      async (uuid) => (uuid === primary ? "NewName" : null),
      async () => {}
    );
  const preview = await run(false);
  assertEqual(preview.counts.proposed, 1, "One verified rename proposed");
  assertEqual(preview.counts.unlinked, 1, "Blank profile skipped");
  assertEqual(
    preview.incomplete,
    2,
    "Invalid and unavailable identities reported"
  );
  assert(
    writes === 0 && transactions === 0,
    "Preview has no mutation or transaction"
  );
  conflict = true;
  assertEqual(
    (await run(true)).counts["review-required"],
    1,
    "Ownership conflict blocks apply"
  );
  conflict = false;
  recovering = true;
  assertEqual(
    (await run(true)).counts["review-required"],
    1,
    "Recovery blocks apply"
  );
  recovering = false;
  stale = true;
  assertEqual(
    (await run(true)).counts.unconfirmed,
    1,
    "Stale evidence cannot overwrite concurrent change"
  );
  assertEqual(writes, 0, "All blocked runs are write-free");
  stale = false;
  const applied = await run(true);
  assertEqual(applied.counts.updated, 1, "Verified linked identity refreshed");
  assertEqual(linked.latestIGN, "NewName", "Canonical IGN updated");
  assertEqual(linked.primaryMinecraftAccount, primary, "Account stays linked");
  assertEqual(
    linked.minecraftAccounts.join(","),
    "OldName,NewName",
    "History recorded once"
  );
  assertEqual(
    signup.minecraftUsername,
    "NewName",
    "Active compatibility name refreshed"
  );
  assertEqual(
    signup.updatedAt.getTime(),
    updatedAt.getTime(),
    "Application edit timestamp preserved"
  );
  assertEqual((await run(true)).counts.unchanged, 1, "Repeat is idempotent");
  assertEqual(writes, 2, "No redundant writes");
});

test("locked event roster projects same-account names without changing saved evidence", () => {
  const original = {
    signupId: "signup",
    discordUserId: "member",
    teamId: "team",
    sideId: "side",
    minecraftUUID: primary.toUpperCase(),
    minecraftUsername: "OldName",
  };
  const renamed = {
    ...original,
    minecraftUUID: primary,
    minecraftUsername: "NewName",
  };
  const game = {
    sides: [],
    audit: [],
    availability: [
      {
        teamId: "team",
        verified: true,
        eligible: [original],
        available: [original],
      },
    ],
  } as any;
  assert(
    sameRosterIdentity(original, renamed),
    "UUID casing and name do not change membership"
  );
  const live = rosterAvailability(game, "team", [renamed], new Set(["member"]));
  assertEqual(
    live.expected[0].minecraftUsername,
    "NewName",
    "Current name projected"
  );
  assertEqual(live.inconsistent.length, 0, "Rename is not an inconsistency");
  assertEqual(original.minecraftUsername, "OldName", "Frozen name unchanged");
});
