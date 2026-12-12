import { test } from "../framework/test";
import { virtualTimerTest } from "../framework/virtualTimers";
import { assert, assertEqual } from "../framework/assert";
import { eventTransaction, lockEvent } from "../../src/logic/EventTransaction";
import {
  assertNoActiveEventDraft,
  isUnfinishedEventDraft,
  normalizeEventTeamName,
} from "../../src/logic/EventTeamService";

virtualTimerTest(
  "shared event transaction retries conflicts but not domain errors",
  async () => {
    const times: number[] = [];
    let attempts = 0;
    const db: any = {
      $transaction: async (operation: any) => operation(db),
    };
    const result = await eventTransaction(db, async () => {
      attempts++;
      times.push(Date.now());
      const code = ["P2034", "P2002", "EVENT_CONFLICT"][attempts - 1];
      if (code) throw Object.assign(new Error("conflict"), { code });
      return "committed";
    });
    assertEqual(
      result,
      "committed",
      "transaction returned the committed result"
    );
    assertEqual(attempts, 4, "all three conflict codes retried");
    for (let i = 1; i < times.length; i++) {
      const base = 25 * 2 ** (i - 1);
      const elapsed = times[i] - times[i - 1];
      assert(
        elapsed >= base && elapsed < base + 25,
        "Exponential retry delay includes bounded jitter"
      );
    }
    attempts = 0;
    let rejected = false;
    const conflictStart = Date.now();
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
    assert(
      Date.now() - conflictStart >= 375 && Date.now() - conflictStart <= 471,
      "Only four bounded backoffs are performed"
    );
    attempts = 0;
    const domainStart = Date.now();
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
    assertEqual(Date.now(), domainStart, "Domain failure does not wait");
  }
);

virtualTimerTest(
  "shared event lock scopes lookup to guild and checks revision",
  async () => {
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
  }
);

test("unfinished event draft states block ordinary edits", async () => {
  for (const status of [
    "ACTIVE",
    "AWAITING_CONFIRMATION",
    "INVALIDATED",
    "COMPLETED",
    "CANCELLED",
    null,
  ] as const) {
    const tx: any = {
      eventDraft: { findUnique: async () => (status ? { status } : null) },
    };
    let rejected = false;
    try {
      await assertNoActiveEventDraft(tx, "event");
    } catch {
      rejected = true;
    }
    assertEqual(
      rejected,
      isUnfinishedEventDraft(status),
      "Guard matches status " + status
    );
    assertEqual(
      rejected,
      status === "ACTIVE" ||
        status === "AWAITING_CONFIRMATION" ||
        status === "INVALIDATED",
      "Only unfinished statuses are blocked"
    );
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
