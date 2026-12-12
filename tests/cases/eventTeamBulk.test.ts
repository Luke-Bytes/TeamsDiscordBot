import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  parseBulkPlayers,
  planBulkTeam,
  EventTeamBulkService,
} from "../../src/logic/EventTeamBulkService";
import EventCommand from "../../src/commands/EventCommand";
import { bulkPreviewText } from "../../src/commands/EventTeamBulkConfirmation";

const team = { id: "a", name: "Alpha", playingCapacity: 3 };
const other = { id: "b", name: "Beta", playingCapacity: null };
const event = {
  id: "e",
  guildId: "g",
  title: "Cup",
  state: "OPEN",
  teamsConfirmedAt: null,
  revision: 0,
};
const row = (id: number, name: string, status = "CONFIRMED") => ({
  id: String(id),
  minecraftUsername: name,
  discordUserId: String(100000000000000000n + BigInt(id)),
  status,
});
const roster = [
  row(1, "Captain"),
  row(2, "One"),
  row(3, "Two"),
  row(4, "Reserve", "RESERVE"),
  row(5, "Withdrawn", "WITHDRAWN"),
  row(6, "OtherCaptain"),
  row(7, "Coach"),
];
const memberships = [
  { id: "m1", signupId: "1", teamId: "a", kind: "PLAYING_CAPTAIN" as const },
  { id: "m3", signupId: "3", teamId: "b", kind: "PLAYER" as const },
  { id: "m6", signupId: "6", teamId: "b", kind: "PLAYING_CAPTAIN" as const },
  {
    id: "m7",
    signupId: "7",
    teamId: "a",
    kind: "NON_PLAYING_CAPTAIN" as const,
  },
];
const plan = (players: string, transfer = false) =>
  planBulkTeam(event, team, [team, other], roster, memberships, {
    players,
    transfer,
  });
async function rejects(fn: () => unknown | Promise<unknown>, pattern: RegExp) {
  let error: unknown;
  try {
    await fn();
  } catch (e) {
    error = e;
  }
  assert(
    error instanceof Error && pattern.test(error.message),
    "expected rejection " + pattern + ", got " + String(error)
  );
}

test("bulk parser supports mixed delimiters and rejects empty/oversized input", async () => {
  assertEqual(
    parseBulkPlayers("One, Two;\nThree | Four").join(","),
    "One,Two,Three,Four",
    "mixed separators"
  );
  await rejects(() => parseBulkPlayers(" , ; "), /1–50/);
  await rejects(() => parseBulkPlayers("a ".repeat(51)), /1–50/);
  await rejects(() => parseBulkPlayers("x".repeat(2001)), /too long/);
  assertEqual(parseBulkPlayers("a ".repeat(50)).length, 50, "limit accepted");
});

test("bulk plan resolves IGN, mention and snowflake; deduplicates and preserves captains", () => {
  const p = plan(
    `CAPTAIN, one, <@!${roster[1].discordUserId}>, ${roster[2].discordUserId}, Coach`,
    true
  );
  assertEqual(p.errors.length, 0, "valid");
  assertEqual(
    p.entries.map((e) => e.action).join(","),
    "skip,assign,transfer,skip",
    "actions"
  );
  assertEqual(p.playingBefore, 1, "coach does not occupy playing slot");
  assertEqual(p.playingAfter, 3, "new and transferred players count");
  assert(
    bulkPreviewText(p).includes("transfer from Beta"),
    "preview identifies source"
  );
});

test("bulk plan rejects unknown ambiguous nonconfirmed and other-team captains", () => {
  const p = plan("Missing, Reserve, Withdrawn, OtherCaptain, Two");
  assertEqual(p.errors.length, 5, "all invalid entries reported");
  assert(
    p.errors.some((e) => e.includes("transfer:true")),
    "transfer opt-in required"
  );
  assert(
    plan("OtherCaptain", true).errors[0].includes("cannot bulk-transfer"),
    "captain protected"
  );
  const ambiguous = planBulkTeam(
    event,
    team,
    [team, other],
    [...roster, row(8, "one", "RESERVE")],
    memberships,
    { players: "ONE", transfer: false }
  );
  assert(
    ambiguous.errors[0].includes("ambiguous"),
    "all statuses considered for ambiguity"
  );
});

test("bulk plan enforces preconfirmation capacity but not confirmed capacity", () => {
  const small = { ...team, playingCapacity: 1 };
  const args = { players: "One", transfer: false };
  assert(
    planBulkTeam(event, small, [small, other], roster, memberships, args).errors
      .length,
    "capacity rejected"
  );
  assertEqual(
    planBulkTeam(
      { ...event, teamsConfirmedAt: new Date() },
      small,
      [small, other],
      roster,
      memberships,
      args
    ).errors.length,
    0,
    "confirmed capacity advisory"
  );
});

test("bulk command builder exposes required options and registered button prefix", () => {
  const command = new EventCommand();
  const data = command.data.toJSON();
  const group: any = data.options?.find((o) => o.name === "team");
  const bulk = group.options.find((o: any) => o.name === "bulk-assign");
  assertEqual(
    bulk.options.map((o: any) => o.name).join(","),
    "team,players,transfer,event",
    "syntax"
  );
  assert(
    bulk.options[0].autocomplete &&
      bulk.options[0].required &&
      bulk.options[1].required,
    "required options"
  );
  assert(command.buttonIds.includes("event_bulk:"), "button routed");
  const assign = group.options.find((o: any) => o.name === "assign");
  assertEqual(
    assign.options.map((o: any) => o.name).join(","),
    "team,participant,event",
    "normal assign syntax unchanged"
  );
  const participant = assign.options[1];
  assert(
    participant.required &&
      participant.autocomplete &&
      participant.max_length === 2000,
    "normal assign accepts long lists and existing autocomplete"
  );
});

function fixture() {
  let state = {
    event: { ...event },
    roster: structuredClone(roster),
    members: structuredClone(memberships) as any[],
    queued: [] as string[],
  };
  let draft: string | null = null;
  let fail = false;
  const db: any = {
    $transaction: async (fn: any) => {
      const next = structuredClone(state);
      const tx = {
        standaloneEvent: {
          findFirst: async ({ where }: any) =>
            where.guildId === "g" && where.id === "e" ? next.event : null,
          updateMany: async () => {
            next.event.revision++;
            return { count: 1 };
          },
        },
        eventDraft: {
          findUnique: async () => (draft ? { status: draft } : null),
        },
        eventTeam: { findMany: async () => [team, other] },
        eventSignup: {
          findMany: async () => next.roster,
          updateMany: async ({ where }: any) => {
            if (fail) throw new Error("queue failed");
            next.queued.push(...where.id.in);
          },
        },
        eventTeamMembership: {
          findMany: async () => next.members,
          createMany: async ({ data }: any) => {
            next.members.push(
              ...data.map((m: any) => ({ ...m, id: "new-" + m.signupId }))
            );
            return { count: data.length };
          },
          updateMany: async ({ where, data }: any) => {
            const rows = next.members.filter((m) => where.id.in.includes(m.id));
            rows.forEach((m) => Object.assign(m, data));
            return { count: rows.length };
          },
        },
      };
      const result = await fn(tx);
      state = next;
      return result;
    },
  };
  return {
    service: new EventTeamBulkService(db),
    state: () => state,
    draft: (v: string) => {
      draft = v;
    },
    fail: () => {
      fail = true;
    },
  };
}
const input = {
  guildId: "g",
  eventId: "e",
  teamId: "a",
  players: "Captain One Two",
  transfer: true,
};

test("bulk service preview is read-only, commit is atomic and queues changed members only", async () => {
  const f = fixture();
  const p = await f.service.preview(input);
  assertEqual(f.state().members.length, 4, "preview does not write");
  const result = await f.service.confirm(input, p);
  assertEqual(result.assigned, 1, "added");
  assertEqual(result.transferred, 1, "moved");
  assertEqual(result.skipped, 1, "captain skipped");
  assertEqual(f.state().queued.join(","), "2,3", "only changes queued");
  assertEqual(
    f.state().members.find((m) => m.signupId === "1").kind,
    "PLAYING_CAPTAIN",
    "captain preserved"
  );
  await rejects(() => f.service.confirm(input, p), /stale/);
  const replay = await f.service.preview(input);
  assert(
    replay.entries.every((e) => e.action === "skip"),
    "repeat is idempotent"
  );
});

test("bulk service rejects stale roster, invalid batch, unfinished drafts and cross-guild requests", async () => {
  const f = fixture();
  const p = await f.service.preview(input);
  f.state().roster[1].status = "WITHDRAWN";
  await rejects(() => f.service.confirm(input, p), /stale/);
  const invalid = await f.service.preview(input);
  await rejects(() => f.service.confirm(input, invalid), /stale/);
  assertEqual(f.state().members.length, 4, "no partial writes");
  await rejects(
    () => f.service.preview({ ...input, guildId: "other" }),
    /not found/
  );
  for (const status of ["ACTIVE", "AWAITING_CONFIRMATION", "INVALIDATED"]) {
    f.draft(status);
    await rejects(() => f.service.preview(input), /draft/);
  }
});

test("normal assign accepts space-separated IGNs and autocomplete signup IDs without a preview", async () => {
  const f = fixture();
  const uuid = "9d745026-0f59-4a4c-98b1-b88294df0720";
  f.state().roster.push({ ...row(8, "NewPlayer"), id: uuid });
  const result = await f.service.assign({
    ...input,
    players: "Captain  ONE " + uuid + " one",
  });
  assertEqual(result.assigned, 2, "two new assignments");
  assertEqual(result.skipped, 1, "existing captain skipped");
  assertEqual(result.transferred, 0, "no transfers");
  assertEqual(
    f.state().queued.join(","),
    "2," + uuid,
    "only new players queued"
  );
  const again = await f.service.assign({ ...input, players: "One NewPlayer" });
  assertEqual(again.assigned, 0, "idempotent retry");
  assertEqual(again.skipped, 2, "both already assigned");
});

test("normal assign rejects entire invalid batch and never transfers members", async () => {
  const f = fixture();
  await rejects(
    () => f.service.assign({ ...input, players: "One Missing Two" }),
    /No players assigned/
  );
  assertEqual(f.state().members.length, 4, "no partial assignment");
  assertEqual(f.state().queued.length, 0, "no role changes queued");
  assertEqual(
    f.state().members.find((m) => m.signupId === "3").teamId,
    "b",
    "no implicit transfer"
  );
  f.fail();
  await rejects(
    () => f.service.assign({ ...input, players: "One" }),
    /queue failed/
  );
  assertEqual(f.state().members.length, 4, "rollback on queue failure");
});

test("bulk service rolls back assignments and transfers when role queue write fails", async () => {
  const f = fixture();
  const p = await f.service.preview(input);
  f.fail();
  await rejects(() => f.service.confirm(input, p), /queue failed/);
  assertEqual(f.state().members.length, 4, "new member rolled back");
  assertEqual(
    f.state().members.find((m) => m.signupId === "3").teamId,
    "b",
    "transfer rolled back"
  );
});
