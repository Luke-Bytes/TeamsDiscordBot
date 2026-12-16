import { test } from "../framework/test";
import { ingestEventGameIdentityReaction } from "../../src/logic/EventGameIdentityReactions";
import { assert, assertEqual } from "../framework/assert";
import type { EventGame, EventSignup } from "@prisma/client";
import { MojangAPI } from "../../src/api/MojangAPI";
import {
  projectActiveSignupIdentities,
  refreshLinkedIdentity,
} from "../../src/logic/EventIdentityRefresh";
import {
  processEventGameIdentityReconciliation,
  reconcileIdentityBatch,
} from "../../src/logic/EventGameIdentityReconciliation";
import { prismaClient } from "../../src/database/prismaClient";
import { startEventGameReminders } from "../../src/logic/EventGameReminders";
import {
  participantChoices,
  preserveParticipantIdentity,
} from "../../src/logic/EventGameRosterState";
import { resolveParticipants } from "../../src/logic/EventGameRules";
import { resolveDraftIdentifier } from "../../src/logic/EventDraftRules";

test("identity reconciliation query avoids unsupported composite-list filters", async () => {
  const originalCount = prismaClient.eventGame.count;
  let queries = 0;
  let time = 0;
  (prismaClient.eventGame as any).count = async ({ where }: any) => {
    queries += 1;
    assert(
      !("deliveries" in where) && !("audit" in where),
      "Composite lists are filtered in memory"
    );
    return 0;
  };
  try {
    const client = { isReady: () => true } as any;
    const now = () => new Date(time);
    await processEventGameIdentityReconciliation(client, now);
    time = 5 * 60_000;
    await processEventGameIdentityReconciliation(client, now);
    assertEqual(queries, 1, "No-work scan backs off for fifteen minutes");
    time = 15 * 60_000;
    await processEventGameIdentityReconciliation(client, now);
    assertEqual(queries, 2, "No-work scan resumes after its idle interval");
  } finally {
    (prismaClient.eventGame as any).count = originalCount;
  }
});

test("identity backfill has its own slower timer than attendance reminders", () => {
  const originalInterval = global.setInterval;
  const delays: number[] = [];
  (global as any).setInterval = (_callback: () => void, delay: number) => {
    delays.push(delay);
    return { unref: () => {} };
  };
  try {
    startEventGameReminders({ isReady: () => false } as any);
  } finally {
    global.setInterval = originalInterval;
  }
  assertEqual(delays.length, 2, "Reminder and backfill use separate timers");
  assertEqual(delays[0], 60_000, "Attendance reminders remain minute based");
  assertEqual(
    delays[1],
    5 * 60_000,
    "Identity backfill runs every five minutes"
  );
});

test("canonical event projection distinguishes missing, conflicting and same-account identities in one read", async () => {
  const uuid = "a".repeat(32);
  const rows = ["rename", "missing", "conflict", "withdrawn"].map((id) => ({
    id,
    discordUserId: id,
    minecraftUUID: uuid.toUpperCase(),
    minecraftUsername: "Old_" + id,
    status: id === "withdrawn" ? "WITHDRAWN" : "CONFIRMED",
  }));
  let reads = 0;
  const db = {
    player: {
      findMany: async () => {
        reads++;
        return [
          {
            discordSnowflake: "rename",
            primaryMinecraftAccount: uuid,
            latestIGN: "NewName",
          },
          {
            discordSnowflake: "conflict",
            primaryMinecraftAccount: "b".repeat(32),
            latestIGN: "OtherName",
          },
        ];
      },
    },
  } as any;
  const projected = await projectActiveSignupIdentities(
    db,
    "OPEN",
    rows as EventSignup[]
  );
  assertEqual(reads, 1, "Batched Player read");
  assertEqual(
    projected[0].minecraftUsername,
    "NewName",
    "Current verified name"
  );
  assertEqual(
    projected[0].minecraftUUID,
    uuid.toUpperCase(),
    "Saved UUID casing retained"
  );
  assertEqual(
    projected[1].identityIssue,
    "missing",
    "Missing canonical account"
  );
  assertEqual(projected[2].identityIssue, "conflict", "Account mismatch");
  assertEqual(
    projected[2].minecraftUsername,
    rows[2].minecraftUsername,
    "Not silently relinked"
  );
  assertEqual(
    projected[3].minecraftUsername,
    rows[3].minecraftUsername,
    "Withdrawal unchanged"
  );
  assertEqual(
    resolveDraftIdentifier(projected, "NewName").id,
    "rename",
    "Draft resolves canonical name"
  );
  assertEqual(
    resolveDraftIdentifier(projected, "rename").id,
    "rename",
    "Draft resolves stable ID"
  );
  let ambiguous = false;
  try {
    resolveDraftIdentifier(
      [...projected, { ...projected[0], id: "duplicate" }],
      "NewName"
    );
  } catch {
    ambiguous = true;
  }
  assert(ambiguous, "Ambiguous names rejected");
  await projectActiveSignupIdentities(db, "FINISHED", rows as EventSignup[]);
  assertEqual(reads, 1, "Historical reads do not query Player");
});

test("event identity reconciliation rotates past twelve with bounded concurrency and honest deferred counts", async () => {
  const ids = Array.from({ length: 73 }, (_, i) => String(i).padStart(3, "0"));
  const seen = new Set<string>();
  let active = 0,
    peak = 0,
    cursor: string | undefined;
  for (let i = 0; i < 4; i++) {
    const batch = await reconcileIdentityBatch(ids, cursor, 0, async (id) => {
      active++;
      peak = Math.max(peak, active);
      seen.add(id);
      await Promise.resolve();
      active--;
      return id === "000" ? "busy" : id === "001" ? "unavailable" : "verified";
    });
    assertEqual(batch.attempted, 24, "Bounded batch");
    assert(batch.deferred >= 49, "Unattempted players remain deferred");
    if (i === 0) {
      assertEqual(batch.unavailable, 1, "Provider outage separated");
      assertEqual(batch.deferred, 50, "Busy attempt remains deferred");
    }
    cursor = batch.cursor;
  }
  assertEqual(seen.size, 73, "All reacting players get an opportunity");
  assertEqual(peak, 4, "Maximum concurrent refreshes");
  let time = 0;
  const limited = await reconcileIdentityBatch(
    ids,
    undefined,
    43,
    async () => {
      time += 11_000;
      return "verified";
    },
    () => time
  );
  assertEqual(limited.attempted, 4, "Stop admitting waves when budget expires");
  assertEqual(
    limited.cursor,
    "046",
    "Restart seed does not always replay the first page"
  );
});

test("identity coalescing never shares a persistence decision across eligibility contexts", async () => {
  const original = MojangAPI.uuidToUsername;
  let release!: (value: string) => void;
  const lookup = new Promise<string>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  let writes = 0;
  const db = {
    player: {
      findUnique: async () => ({ primaryMinecraftAccount: "a".repeat(32) }),
    },
    $transaction: async () => {
      writes++;
      throw new Error("Unexpected persistence");
    },
  } as any;
  MojangAPI.uuidToUsername = async () => {
    calls++;
    return lookup;
  };
  try {
    const context = {
      key: "guild-game-delivery-a",
      beforePersist: async () => false,
      check: async () => true,
    };
    const first = refreshLinkedIdentity("coalesce-event-player", db, context);
    const duplicate = refreshLinkedIdentity(
      "coalesce-event-player",
      db,
      context
    );
    assert(first === duplicate, "Exact duplicate shares work");
    assertEqual(
      await refreshLinkedIdentity("coalesce-event-player", db, {
        ...context,
        key: "guild-game-delivery-b",
      }),
      "busy",
      "Other context must retry independently"
    );
    release("VerifiedName");
    assertEqual(
      await first,
      "ineligible",
      "Eligibility change before persistence"
    );
    assertEqual(calls, 1, "One provider call");
    assertEqual(writes, 0, "No writes for ineligible reaction");
    MojangAPI.uuidToUsername = async () => null;
    assertEqual(
      await refreshLinkedIdentity("outage-event-player", db, context),
      "unavailable",
      "Provider outage is not a link change"
    );
  } finally {
    MojangAPI.uuidToUsername = original;
  }
});

test("gateway identity refresh requires exact announcement, current playing membership and bot-authored evidence", async () => {
  const delivery = {
    teamId: "team",
    channelId: "identity-test-channel",
    roleId: "identity-test-role",
    messageId: "message",
    status: "READY",
  };
  const game = {
    id: "game",
    eventId: "event",
    revision: 1,
    status: "SCHEDULED",
    availabilityStatus: "OPEN",
    deliveries: [delivery],
    audit: [],
    result: null,
    actualStartAt: null,
  };
  let current = game;
  let member = true;
  let role = true;
  let lookups = 0;
  let writes = 0;
  const guild = {
    id: "guild",
    client: { user: { id: "bot" } },
    members: {
      fetch: async ({ user }: any) => ({
        id: user,
        guild: { id: "guild" },
        user: { bot: false },
        roles: { cache: new Set(role ? [delivery.roleId] : []) },
      }),
    },
  };
  const message = {
    id: "message",
    channelId: delivery.channelId,
    guildId: guild.id,
    guild,
    partial: false,
    author: { id: "bot" },
    embeds: [{ footer: { text: "EVENT_GAME:v1:game:team" } }],
  };
  const reaction = { partial: false, emoji: { name: "✅", id: null }, message };
  const user = { id: "gateway-identity-user", bot: false, partial: false };
  const player = {
    id: "player",
    discordSnowflake: user.id,
    primaryMinecraftAccount: "a".repeat(32),
    latestIGN: "OldName",
    minecraftAccounts: ["OldName"],
  };
  const event = { id: "event", guildId: "guild", revision: 1, state: "OPEN" };
  const db: any = {
    eventGame: {
      findMany: async ({ where }: any) =>
        where.event.is.guildId === guild.id &&
        where.deliveries.some.messageId === delivery.messageId
          ? [game]
          : [],
      findUnique: async () => current,
    },
    standaloneEvent: {
      findFirst: async ({ where }: any) =>
        where.guildId === guild.id ? event : null,
      findMany: async () => [],
      updateMany: async () => ({ count: 1 }),
    },
    eventGuildState: { findUnique: async () => ({ currentEventId: "event" }) },
    eventSignup: {
      findUnique: async () => ({ id: "signup", status: "CONFIRMED" }),
      findMany: async () => [],
    },
    eventTeam: {
      findFirst: async () => ({
        id: "team",
        discordTextChannelId: delivery.channelId,
        discordRoleId: delivery.roleId,
        resourceOperation: null,
      }),
    },
    eventTeamMembership: {
      findFirst: async () => (member ? { id: "membership" } : null),
    },
    player: {
      findUnique: async () => player,
      findRaw: async () => [],
      updateMany: async () => {
        writes++;
        return { count: 1 };
      },
    },
    $transaction: async (work: any) => work(db),
  };
  const original = MojangAPI.uuidToUsername;
  MojangAPI.uuidToUsername = async () => {
    lookups++;
    return "NewName";
  };
  const ingest = (r: any, u: any = user) =>
    ingestEventGameIdentityReaction(r, u, db);
  try {
    await ingest({ ...reaction, emoji: { name: "❌", id: null } });
    await ingest(reaction, { ...user, bot: true });
    await ingest({
      ...reaction,
      message: { ...message, author: { id: "other" } },
    });
    await ingest({
      ...reaction,
      message: {
        ...message,
        embeds: [{ footer: { text: "EVENT_GAME:v1:other:team" } }],
      },
    });
    await ingest({
      ...reaction,
      message: { ...message, id: "copied-message" },
    });
    await ingest({ ...reaction, message: { ...message, guildId: "wrong" } });
    member = false;
    await ingest(reaction);
    member = true;
    role = false;
    await ingest(reaction);
    role = true;
    current = { ...game, revision: 2 };
    await ingest(reaction);
    current = game;
    assertEqual(lookups, 0, "Rejected evidence never reaches provider");
    await ingest(
      { ...reaction, partial: true, fetch: async () => reaction },
      { ...user, partial: true, fetch: async () => user }
    );
    assertEqual(
      lookups,
      1,
      "Legitimate partial reaction resolves and refreshes"
    );
    assertEqual(writes, 1, "Verified account name persisted");
    await ingest(reaction);
    assertEqual(lookups, 1, "Duplicate reaction throttled");
    MojangAPI.uuidToUsername = async () => {
      lookups++;
      member = false;
      return "NewName";
    };
    await ingest(reaction, { ...user, id: "gateway-changed-member" });
    assertEqual(writes, 1, "Eligibility rechecked before database write");
  } finally {
    MojangAPI.uuidToUsername = original;
  }
});

test("participant corrections retain historical account evidence while current selectors show renamed players", () => {
  const saved = {
    signupId: "signup",
    discordUserId: "123456789012345678",
    teamId: "team",
    sideId: "side",
    minecraftUUID: "a".repeat(32),
    minecraftUsername: "OldName",
  };
  const renamed = { ...saved, minecraftUsername: "NewName" };
  const game = {
    participants: [saved],
    availabilityStatus: "CLOSED",
    audit: [],
    availability: [],
  } as unknown as EventGame;
  assertEqual(
    participantChoices(game, "team", [renamed])[0].minecraftUsername,
    "NewName",
    "Current selector"
  );
  assertEqual(
    participantChoices(game, "team", []).length,
    1,
    "Previously recorded member remains selectable"
  );
  assertEqual(
    preserveParticipantIdentity(game, renamed).minecraftUsername,
    "OldName",
    "Historical record preserved"
  );
  assertEqual(
    resolveParticipants(saved.discordUserId, [], [], "team", "side", false, [
      saved,
    ])[0],
    saved,
    "Stable target retains prior evidence"
  );
  let rejected = false;
  try {
    preserveParticipantIdentity(game, {
      ...renamed,
      minecraftUUID: "b".repeat(32),
    });
  } catch {
    rejected = true;
  }
  assert(rejected, "Cannot rewrite historical account attribution");
});
