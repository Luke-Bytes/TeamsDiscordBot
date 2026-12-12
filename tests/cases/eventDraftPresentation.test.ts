import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  draftPages,
  draftPayload,
  publicDraftAnswers,
} from "../../src/commands/EventDraftPresentation";
import {
  balancedDraftCapacities,
  nextDraftTurn,
  spentDraftSlots,
} from "../../src/logic/EventDraftRules";
import type { EventDraftView } from "../../src/logic/EventDraftService";
import type { StandaloneEvent } from "@prisma/client";
import { EVENT_DRAFT_DISCLOSURE_VERSION } from "../../src/logic/EventDraftDisclosure";

test("large event draft displays preserve every player and obey Discord limits with hostile answers", () => {
  const questions = Array.from({ length: 20 }, (_, i) => ({
    id: "q" + i,
    label: "Question " + i + " @everyone **" + "X".repeat(150),
    type: "SHORT_TEXT",
    required: false,
  }));
  const event = {
    title: "Cup " + "T".repeat(150),
    formRevision: 4,
    questions,
  } as unknown as StandaloneEvent;
  const roster = Array.from({ length: 240 }, (_, i) => ({
    id: "p" + i,
    discordUserId: String(1000 + i),
    minecraftUsername: "Player" + String(i).padStart(3, "0"),
    status: "CONFIRMED",
  }));
  const answers = roster.map((r, i) => ({
    id: r.id,
    status: r.status,
    acceptedFormRevision: i === 17 ? 3 : 4,
    draftDisclosureVersion: i === 16 ? null : EVENT_DRAFT_DISCLOSURE_VERSION,
    answers: Object.fromEntries(
      questions.map((q, j) => [
        q.id,
        j === 19
          ? "UNSELECTED"
          : i === 16
            ? "legacy-answer"
            : i === 17
              ? "older-form-answer"
              : "@everyone <@123> ** " + "x".repeat(1000),
      ])
    ),
  }));
  const view = {
    draft: {
      runId: "acaf1000-0000-4000-8000-000000000000",
      status: "ACTIVE",
      format: "SNAKE",
      revision: 999,
      pickCount: 16,
      selectedQuestionIds: questions.slice(0, 19).map((q) => q.id),
    },
    configurationIssue: null,
    roster,
    eligiblePlayers: roster.slice(16),
    nextTurn: {
      teamId: "t0",
      captainSignupId: "p0",
      captainDiscordId: "1000",
      cursor: 0,
    },
    teams: Array.from({ length: 16 }, (_, i) => ({
      id: "t" + i,
      name: "Team " + i + " " + "X".repeat(75),
      playingCapacity: 15,
      memberships: [
        {
          signupId: "p" + i,
          kind: i % 2 ? "NON_PLAYING_CAPTAIN" : "PLAYING_CAPTAIN",
        },
      ],
    })),
  } as unknown as EventDraftView;
  const pages = draftPages(event, view, answers);
  const all = pages.pool.join("\n");
  for (const row of roster.slice(16))
    assert(
      all.includes(row.minecraftUsername),
      "Every eligible name is present"
    );
  assert(!all.includes("Player000"), "Captain excluded from pool");
  for (const forbidden of ["UNSELECTED", "@everyone", "<@123>"])
    assert(!all.includes(forbidden), "Never publish " + forbidden);
  assert(
    !all.includes("legacy-answer"),
    "Legacy signup answers stay private until explicit disclosure acceptance"
  );
  assert(
    !all.includes("older-form-answer"),
    "Older form answers stay private until current form acceptance"
  );
  assert(all.includes("＠everyone"), "Mention neutralized");
  for (const kind of ["teams", "pool"] as const)
    for (let p = 0; p < pages[kind].length; p++) {
      const result = draftPayload(view, pages, kind, p);
      assertEqual(result.content, "", "No raw marker in message body");
      const embed = result.embeds[0].toJSON();
      assert((embed.description?.length ?? 0) <= 4096, "Discord embed limit");
      assert(
        !!embed.footer?.text.startsWith("EVENT_DRAFT:v1:"),
        "Recovery marker retained"
      );
      assertEqual(result.allowedMentions.parse.length, 0, "No mention parsing");
      for (const row of result.components) {
        const json = row.toJSON();
        assert(json.components.length <= 5, "Component count limit");
        for (const c of json.components)
          if ("custom_id" in c)
            assert(c.custom_id!.length <= 100, "Custom ID limit");
      }
    }
  assertEqual(
    publicDraftAnswers(event, answers[18], ["missing"]).length,
    0,
    "Deleted question excluded"
  );
  const revised = {
    ...event,
    questions: [
      { id: "q0", label: "Changed", type: "SINGLE_CHOICE", options: ["valid"] },
    ],
  } as unknown as StandaloneEvent;
  assertEqual(
    publicDraftAnswers(revised, answers[18], ["q0"]).length,
    0,
    "Incompatible choice excluded"
  );
  for (const status of ["INVALIDATED", "CANCELLED", "COMPLETED"] as const) {
    const terminal = {
      ...view,
      nextTurn: null,
      draft: { ...view.draft, status, invalidationReason: "Previous issue" },
    };
    const p = draftPages(event, terminal, answers);
    assertEqual(p.pool.join(""), "(none)", "Inactive draft hides answers");
    if (status !== "INVALIDATED") {
      assert(
        p.header.includes(status === "CANCELLED" ? "Cancelled" : "Completed"),
        "Terminal state supersedes previous invalidation"
      );
      assert(
        !p.header.includes("must cancel"),
        "No stale cancellation instruction"
      );
      assertEqual(
        draftPayload(terminal, p, "teams", 0).components.length,
        0,
        "Terminal controls removed"
      );
    }
  }
});

test("1920 seeded standard and snake schedules match an independent round-by-round oracle", () => {
  let seed = 0x5eed;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  let cases = 0;
  for (let n = 2; n <= 16; n++)
    for (let trial = 0; trial < 64; trial++)
      for (const format of ["STANDARD", "SNAKE"] as const) {
        const order = Array.from({ length: n }, (_, i) => "t" + i);
        const total = n + (rand() % (n * 6));
        const captains = order.filter(() => rand() % 3 === 0);
        const capacities = balancedDraftCapacities(order, total);
        const slots = Object.fromEntries(
          order.map((t) => [
            t,
            (capacities.get(t) ?? 0) - Number(captains.includes(t)),
          ])
        );
        const expected: { teamId: string; cursor: number }[] = [];
        let cursor = 0;
        for (let round = 0; round < 8; round++) {
          const roundOrder =
            format === "SNAKE" && round % 2 ? [...order].reverse() : order;
          for (const teamId of roundOrder) {
            if (slots[teamId] > 0) {
              expected.push({ teamId, cursor });
              slots[teamId]--;
            }
            cursor++;
          }
        }
        assert(
          Object.values(slots).every((v) => v === 0),
          "Oracle exhausted slots"
        );
        const actual = Object.fromEntries(
          order.map((t) => [t, Number(captains.includes(t))])
        );
        let next = 0;
        for (const turn of expected) {
          const found = nextDraftTurn(
            order,
            format,
            next,
            (t) => actual[t] < capacities.get(t)!
          );
          assertEqual(
            JSON.stringify(found),
            JSON.stringify({ cursor: turn.cursor, teamId: turn.teamId }),
            "Next scheduled pick"
          );
          actual[turn.teamId]++;
          next = turn.cursor + 1;
        }
        assertEqual(
          nextDraftTurn(
            order,
            format,
            next,
            (t) => actual[t] < capacities.get(t)!
          ),
          null,
          "Full teams terminate"
        );
        const reconstructed = spentDraftSlots(
          order,
          format,
          capacities,
          captains,
          expected.length
        );
        assertEqual(
          reconstructed.cursor,
          next,
          "Persisted cursor reconstruction"
        );
        for (const t of order)
          assertEqual(
            reconstructed.spent.get(t),
            capacities.get(t),
            "All slots spent"
          );
        cases++;
      }
  assertEqual(cases, 1920, "All seeded cases executed");
});
