import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  balancedDraftCapacities,
  draftTeamAt,
  nextDraftTurn,
  resolveDraftIdentifier,
  spentDraftSlots,
  validateDraftOrder,
} from "../../src/logic/EventDraftRules";

test("event draft standard and snake cycles for two, four and sixteen teams", () => {
  for (const n of [2, 4, 16]) {
    const order = Array.from({ length: n }, (_, i) => String(n - i));
    const standard = Array.from({ length: n * 2 }, (_, i) =>
      draftTeamAt(order, "STANDARD", i)
    );
    const snake = Array.from({ length: n * 2 }, (_, i) =>
      draftTeamAt(order, "SNAKE", i)
    );
    assertEqual(
      standard.join(","),
      [...order, ...order].join(","),
      "standard order"
    );
    assertEqual(
      snake.join(","),
      [...order, ...[...order].reverse()].join(","),
      "snake order"
    );
    assertEqual(draftTeamAt(order, "SNAKE", 2 * n), order[0], "third round");
    assertEqual(
      nextDraftTurn(order, "SNAKE", n - 1, (id) => id === order[0])?.cursor,
      2 * n - 1,
      "skip full teams in both directions"
    );
    assertEqual(
      nextDraftTurn(order, "STANDARD", 0, () => false),
      null,
      "all full terminates"
    );
    assertEqual(
      nextDraftTurn(order, "SNAKE", 0, () => false),
      null,
      "all full terminates"
    );
    const caps = balancedDraftCapacities(order, 2 * n + 1);
    assertEqual(caps.get(order[0]), 3, "remainder to first team");
    assertEqual(caps.get(order[1]), 2, "other teams receive base");
  }
});

test("withdrawn draft picks do not restore spent capacity", () => {
  const order = ["A", "B", "C", "D"];
  const caps = balancedDraftCapacities(order, 8);
  // All captains play. A's sole player was picked and then withdrew.
  const { spent, cursor } = spentDraftSlots(order, "STANDARD", caps, order, 1);
  assertEqual(spent.get("A"), 2, "A's spent slot survives withdrawal");
  assertEqual(cursor, 1, "No rewind");
  const next = nextDraftTurn(
    order,
    "STANDARD",
    cursor,
    (id) => spent.get(id)! < caps.get(id)!
  );
  assertEqual(next?.teamId, "B", "B retains its scheduled turn");
  const full = spentDraftSlots(order, "STANDARD", caps, order, 4);
  assertEqual(
    nextDraftTurn(
      order,
      "STANDARD",
      full.cursor,
      (id) => full.spent.get(id)! < caps.get(id)!
    ),
    null,
    "No replacement pick after full allocation"
  );
});

test("draft rules reject incomplete order and insufficient playing participants", () => {
  for (const work of [
    () => validateDraftOrder(["A", "B"], ["A", "A"]),
    () => validateDraftOrder(["A", "A"], ["A", "B"]),
    () => validateDraftOrder(["A", "B"], ["A", "C"]),
    () => validateDraftOrder(["A", "B"], ["A"]),
    () => balancedDraftCapacities(["A", "B"], 1),
  ]) {
    let failed = false;
    try {
      work();
    } catch {
      failed = true;
    }
    assert(failed, "invalid draft rejected");
  }
});

test("balanced event drafts exhaust capacity without overfilling across team counts and captain mixes", () => {
  for (let n = 2; n <= 16; n++) {
    const order = Array.from({ length: n }, (_, i) => String(i));
    for (let extra = 0; extra <= n; extra++) {
      const total = n + extra;
      const caps = balancedDraftCapacities(order, total);
      const sizes = [...caps.values()];
      assertEqual(
        sizes.reduce((a, b) => a + b, 0),
        total,
        "capacity total"
      );
      assert(Math.max(...sizes) - Math.min(...sizes) <= 1, "balanced sizes");
      for (const captains of [[], order.filter((_, i) => i % 2 === 0), order]) {
        for (const format of ["STANDARD", "SNAKE"] as const) {
          const picks = total - captains.length;
          const full = spentDraftSlots(order, format, caps, captains, picks);
          for (const id of order) {
            assertEqual(full.spent.get(id), caps.get(id), "all slots filled");
          }
          assertEqual(
            nextDraftTurn(order, format, full.cursor, () => false),
            null,
            "exhaustion terminates"
          );
          if (picks > 0) {
            const before = spentDraftSlots(
              order,
              format,
              caps,
              captains,
              picks - 1
            );
            const turn = nextDraftTurn(
              order,
              format,
              before.cursor,
              (id) => before.spent.get(id)! < caps.get(id)!
            );
            assert(turn !== null, "last pick is still available");
            assertEqual(
              turn!.cursor + 1,
              full.cursor,
              "last pick advances persisted cursor"
            );
            for (const id of order) {
              assertEqual(
                full.spent.get(id)! - before.spent.get(id)!,
                Number(id === turn!.teamId),
                "exactly one slot spent"
              );
            }
          }
        }
      }
    }
  }
});

test("draft identifier matching is roster scoped and rejects ambiguous names", () => {
  const a = { id: "a", discordUserId: "123", minecraftUsername: "PlayerOne" };
  const b = { id: "b", discordUserId: "456", minecraftUsername: "PLAYERONE" };
  assertEqual(
    resolveDraftIdentifier([a], " playerone ").id,
    "a",
    "case insensitive"
  );
  assertEqual(
    resolveDraftIdentifier([a, b], "<@!456>").id,
    "b",
    "mention disambiguates"
  );
  for (const identifier of ["playerone", "<@789>", "unknown"]) {
    let failed = false;
    try {
      resolveDraftIdentifier([a, b], identifier);
    } catch {
      failed = true;
    }
    assert(failed, "ambiguous or missing identifier rejected");
  }
});
