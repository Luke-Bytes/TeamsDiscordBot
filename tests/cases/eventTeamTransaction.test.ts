import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import { eventTransaction, lockEvent } from "../../src/logic/EventTransaction";
import {
  assertNoActiveEventDraft,
  isUnfinishedEventDraft,
  normalizeEventTeamName,
} from "../../src/logic/EventTeamService";

test("shared event transaction retries conflicts but not domain errors", async () => {
  let attempts = 0;
  const db: any = {
    $transaction: async (operation: any) => operation(db),
  };
  const result = await eventTransaction(db, async () => {
    attempts++;
    const code = ["P2034", "P2002", "EVENT_CONFLICT"][attempts - 1];
    if (code) throw Object.assign(new Error("conflict"), { code });
    return "committed";
  });
  assertEqual(result, "committed", "transaction returned the committed result");
  assertEqual(attempts, 4, "all three conflict codes retried");
  attempts = 0;
  let rejected = false;
  try {
    await eventTransaction(db, async () => {
      attempts++;
      throw Object.assign(new Error("conflict"), { code: "P2034" });
    });
  } catch {
    rejected = true;
  }
  assert(rejected, "persistent conflict rejected");
  assertEqual(attempts, 5, "retry limit preserved");
  attempts = 0;
  try {
    await eventTransaction(db, async () => {
      attempts++;
      throw new Error("domain error");
    });
  } catch (error) {
    assertEqual(
      (error as Error).message,
      "domain error",
      "domain error preserved"
    );
  }
  assertEqual(attempts, 1, "domain errors are not retried");
});

test("shared event lock scopes lookup to guild and checks revision", async () => {
  let revision = 4;
  let conflict = true;
  let attempts = 0;
  const db: any = {
    $transaction: async (operation: any) => operation(db),
    standaloneEvent: {
      findFirst: async ({ where }: any) => {
        attempts++;
        return where.guildId === "guild" && where.id === "event"
          ? { id: "event", revision }
          : null;
      },
      updateMany: async ({ where, data }: any) => {
        if (conflict) {
          conflict = false;
          revision++;
          return { count: 0 };
        }
        assertEqual(where.revision, revision, "fresh revision used");
        revision += data.revision.increment;
        return { count: 1 };
      },
    },
  };
  await eventTransaction(db, (tx) => lockEvent(tx, "guild", "event"));
  assertEqual(attempts, 2, "stale lock causes a fresh transaction");
  assertEqual(revision, 6, "one successful lock after competing write");
  let rejected = false;
  try {
    await eventTransaction(db, (tx) => lockEvent(tx, "other", "event"));
  } catch {
    rejected = true;
  }
  assert(rejected, "wrong guild rejected");
  assertEqual(revision, 6, "wrong guild did not write");
});

test("unfinished event draft states block ordinary edits", async () => {
  for (const status of ["ACTIVE", "AWAITING_CONFIRMATION", "INVALIDATED", "COMPLETED", "CANCELLED", null] as const) {
    const tx: any = {
      eventDraft: { findUnique: async () => status ? { status } : null },
    };
    let rejected = false;
    try {
      await assertNoActiveEventDraft(tx, "event");
    } catch {
      rejected = true;
    }
    assertEqual(rejected, isUnfinishedEventDraft(status), "Guard matches status " + status);
    assertEqual(rejected, status === "ACTIVE" || status === "AWAITING_CONFIRMATION" || status === "INVALIDATED", "Only unfinished statuses are blocked");
  }
});

test("event team names use trimmed case-insensitive NFC keys", () => {
  const a = normalizeEventTeamName("  CAFÉ  ");
  const b = normalizeEventTeamName("Cafe\u0301");
  assertEqual(a.name, "CAFÉ", "display case retained");
  assertEqual(a.nameKey, b.nameKey, "equivalent names share a key");
  let rejected = false;
  try {
    normalizeEventTeamName("   ");
  } catch {
    rejected = true;
  }
  assert(rejected, "blank team name rejected");
});
