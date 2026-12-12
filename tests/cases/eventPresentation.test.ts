import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  eventResponseGrid,
  eventStatsEmbed,
  eventExportCsv,
  eventRosterText,
  eventTeamSummary,
  eventTeamListEmbeds,
} from "../../src/commands/EventPresentation";
import {
  summaryEmbeds,
  presentationText,
  eventStatusLabel,
} from "../../src/util/DiscordPresentation";

const event: any = {
  id: "cup",
  title: "Community Cup",
  state: "OPEN",
  capacity: 8,
  questions: [
    { id: "q1", label: "Preferred role?", type: "SHORT_TEXT", required: true },
    { id: "q2", label: "Availability?", type: "LONG_TEXT", required: false },
  ],
};
function entry(n: number, status = "CONFIRMED"): any {
  return {
    discordUserId: String(n),
    minecraftUsername: `Player${n}`,
    status,
    answers: {
      q1: n === 1 ? "@everyone " + "x".repeat(1000) : "Defender",
      q2: n === 2 ? ["Monday", "Tuesday"] : "",
    },
  };
}

test("shared summary embeds retain large lists, stay within Discord limits and neutralise user text", () => {
  const lines = Array.from({ length: 400 }, (_, i) => `Player${i} — Confirmed`);
  const pages = summaryEmbeds("Roster", lines.join("\n"));
  assert(pages.length > 1, "Long list paginates");
  assertEqual(
    pages.map((page) => page.toJSON().description).join("\n"),
    lines.join("\n"),
    "Every roster entry retained"
  );
  for (const page of pages) {
    const payload = page.toJSON();
    assert(
      page.length <= 6000 && payload.description!.length <= 4096,
      "Discord embed limits"
    );
    assert(payload.footer?.text.includes("Page"), "Continuation navigation");
  }
  const escaped = presentationText("@everyone <@123> **name**");
  assert(
    !escaped.includes("@everyone") &&
      !escaped.includes("<@123>") &&
      escaped.includes("\\*"),
    "Mentions and markdown neutralised"
  );
  assertEqual(
    eventStatusLabel("RESERVE"),
    "On the reserve list",
    "User-facing status label"
  );
  assertEqual(
    summaryEmbeds("Roster", "")[0].toJSON().description,
    "Nothing to show yet.",
    "Empty state"
  );
});

test("event response grid pages players and selects a question without exposing full long answers", () => {
  const rows = Array.from({ length: 13 }, (_, n) =>
    entry(n + 1, n === 12 ? "WITHDRAWN" : "CONFIRMED")
  );
  const first = eventResponseGrid(event, rows).toJSON();
  assert(first.description!.includes("Question 1/2"), "question heading shown");
  assertEqual(first.fields!.length, 6, "bounded embed grid size");
  assert(
    first.fields![0].value.includes("＠everyone"),
    "answer retained without a mass mention"
  );
  assert(
    first.fields![0].value.includes("truncated"),
    "very long answers clearly shortened"
  );
  assert(
    !first.fields!.some((field) => field.name.includes("Player13")),
    "first page excludes later signups"
  );
  const last = eventResponseGrid(event, rows, 2, 3).toJSON();
  assertEqual(last.fields!.length, 1, "final page contains remaining entry");
  assert(last.description!.includes("Question 2/2"), "selected question shown");
  assert(last.fields![0].name.includes("Player13"), "last signup included");
  assert(last.fields![0].name.includes("Withdrawn"), "withdrawal marked");
});

test("event response and stats embeds handle no entries and no questions", () => {
  const empty = { ...event, questions: [] };
  const grid = eventResponseGrid(empty, []).toJSON();
  assert(
    grid.description!.includes("No responses yet"),
    "empty state explicit"
  );
  assertEqual(grid.fields?.length ?? 0, 0, "no fabricated rows");
  const stats = eventStatsEmbed(event, [
    entry(1),
    entry(2),
    entry(3, "RESERVE"),
    entry(4, "WITHDRAWN"),
  ]).toJSON();
  const fields = Object.fromEntries(
    stats.fields!.map((field) => [field.name, field.value])
  );
  assertEqual(fields["Total entries"], "4", "withdrawn are included in total");
  assertEqual(fields["Active entries"], "3", "withdrawn not active");
  assertEqual(fields["Confirmed"], "2", "confirmed counted");
  assertEqual(fields["Reserves"], "1", "reserves counted");
  assertEqual(fields["Withdrawn"], "1", "withdrawals counted");
  assert(
    fields["Capacity"].includes("6 places left"),
    "remaining places based on confirmed"
  );
  assertEqual(
    eventStatsEmbed({ ...event, capacity: null }, []).toJSON().fields![5].value,
    "Unlimited",
    "unlimited capacity described"
  );
});

test("team roster and export formatting join stable signup IDs and preserve legacy columns", () => {
  const rows = [
    {
      ...entry(1),
      id: "signup1",
      minecraftUsername: "Renamed",
      acceptedTermsAt: new Date(0),
      queuedAt: new Date(0),
      minecraftUUID: "a".repeat(32),
    },
    {
      ...entry(2, "RESERVE"),
      id: "signup2",
      acceptedTermsAt: new Date(0),
      queuedAt: new Date(0),
      minecraftUUID: "b".repeat(32),
    },
    {
      ...entry(3),
      id: "signup3",
      acceptedTermsAt: new Date(0),
      queuedAt: new Date(0),
      minecraftUUID: "c".repeat(32),
    },
  ];
  const teams = [
    {
      name: '=Team,"Blue"',
      memberships: [
        { signupId: "signup1", kind: "NON_PLAYING_CAPTAIN" as const },
        { signupId: "signup3", kind: "PLAYING_CAPTAIN" as const },
      ],
    },
  ];
  const roster = eventRosterText(rows, teams);
  assert(roster.includes("Renamed — Confirmed"), "Current name retained");
  assert(
    roster.includes("Non-playing captain") &&
      roster.includes("Playing captain"),
    "Both captain types shown"
  );
  assert(
    roster.includes("Player2 — On the reserve list — <@2>"),
    "Reserve distinction retained"
  );
  assert(
    !roster.includes("Defender"),
    "Roster does not contain private answers"
  );
  const legacyCsv = eventExportCsv(event, rows, []);
  const csv = eventExportCsv(event, rows, teams);
  assertEqual(
    csv.split("\r\n")[0],
    legacyCsv.split("\r\n")[0] + ',"Team","Team participation"',
    "Existing columns unchanged"
  );
  assert(
    csv.includes("Non-playing captain") && csv.includes("Playing captain"),
    "Captain statuses exported"
  );
  assert(
    csv.includes(`"'=Team,""Blue"""`),
    "Team name receives existing CSV protection"
  );
  assertEqual(
    eventTeamSummary(event, []),
    "",
    "No-team events retain original view"
  );
  assert(
    eventTeamSummary(
      { teamsConfirmedAt: new Date() },
      teams,
      "COMPLETED"
    ).includes("Confirmed"),
    "Historical team summary retained"
  );
});

test("unassigned roster contains only confirmed signups without any team membership", () => {
  const rows = [
    { ...entry(1), id: "free" },
    { ...entry(2), id: "player" },
    { ...entry(3), id: "playing-captain" },
    { ...entry(4), id: "non-playing-captain" },
    { ...entry(5, "RESERVE"), id: "reserve" },
    { ...entry(6, "WITHDRAWN"), id: "withdrawn" },
  ];
  const teams = [
    {
      name: "Blue",
      memberships: [
        { signupId: "player", kind: "PLAYER" as const },
        { signupId: "playing-captain", kind: "PLAYING_CAPTAIN" as const },
        {
          signupId: "non-playing-captain",
          kind: "NON_PLAYING_CAPTAIN" as const,
        },
      ],
    },
  ];
  assertEqual(
    eventRosterText(rows, teams, true),
    "**Confirmed players without a team (1)**\n1. Player1 — <@1>",
    "Only the confirmed unassigned player is shown"
  );
  assertEqual(
    eventRosterText(rows.slice(1), teams, true),
    "**Confirmed players without a team (0)**\nNo confirmed players without a team.",
    "Empty filtered roster is explicit"
  );
  assert(
    eventRosterText(rows, [], true).includes("without a team (4)"),
    "No teams means every confirmed signup is unassigned"
  );
  assertEqual(
    eventRosterText(rows, teams, false),
    eventRosterText(rows, teams),
    "False retains the full roster"
  );
});

test("event team list uses compact captain-first fields with playing counts", () => {
  const rows = [
    { id: "a", minecraftUsername: "DantePeulis" },
    { id: "b", minecraftUsername: "EggsNihilo" },
    { id: "c", minecraftUsername: "NonPlaying" },
    { id: "d", minecraftUsername: "Ice_otter" },
  ];
  const teams = [
    {
      id: "secret-team-id",
      name: "eggs",
      playingCapacity: 12,
      memberships: [
        { signupId: "a", kind: "PLAYER" as const },
        { signupId: "b", kind: "PLAYING_CAPTAIN" as const },
        { signupId: "d", kind: "PLAYER" as const },
      ],
    },
    {
      name: "wized",
      playingCapacity: null,
      memberships: [
        { signupId: "missing", kind: "PLAYER" as const },
        { signupId: "c", kind: "NON_PLAYING_CAPTAIN" as const },
      ],
    },
    { name: "empty", playingCapacity: 5, memberships: [] },
  ];
  const pages = eventTeamListEmbeds(event, rows, teams);
  assertEqual(pages.length, 1, "Small rosters use one embed");
  const data = pages[0].toJSON();
  assertEqual(data.fields![0].name, "eggs — 3/12", "Playing capacity");
  assertEqual(
    data.fields![0].value.split("\n")[0],
    "**EggsNihilo**",
    "Captain first and bold"
  );
  assertEqual(
    data.fields![0].value.split("\n")[1],
    "DantePeulis",
    "No player suffix"
  );
  assert(data.fields![0].value.includes("Ice\\_otter"), "IGN markdown escaped");
  assertEqual(
    data.fields![1].name,
    "wized — 1/∞",
    "Non-playing captain excluded from playing count"
  );
  assertEqual(
    data.fields![1].value,
    "**NonPlaying** *(non-playing)*\nUnknown",
    "Non-playing and missing signup display"
  );
  assertEqual(data.fields![2].name, "\u200b", "Two-column layout spacer");
  assertEqual(data.fields![3].value, "*No members yet.*", "Empty team display");
  assert(
    data.description!.includes("3 teams · 4 playing"),
    "Total roster count"
  );
  assert(!JSON.stringify(data).includes("secret-team-id"), "No internal IDs");
  assert(
    eventTeamListEmbeds(event, [], [])[0]
      .toJSON()
      .description!.includes("No event teams yet."),
    "No teams display"
  );
});

test("event team list paginates oversized rosters without losing names", () => {
  const rows = Array.from({ length: 640 }, (_, n) => ({
    id: String(n),
    minecraftUsername: `Member${String(n).padStart(4, "0")}`,
  }));
  const teams = Array.from({ length: 16 }, (_, n) => ({
    name: `Team ${n}`,
    playingCapacity: null,
    memberships: rows.slice(n * 40, (n + 1) * 40).map((r, i) => ({
      signupId: r.id,
      kind: i === 39 ? ("PLAYING_CAPTAIN" as const) : ("PLAYER" as const),
    })),
  }));
  // Exercise both oversized individual fields and the aggregate page budget.
  teams[0].memberships = teams.slice(0, 4).flatMap((t) => t.memberships);
  teams.splice(1, 3);
  const pages = eventTeamListEmbeds(event, rows, teams);
  assert(pages.length > 1, "Multiple messages for large roster");
  const values: string[] = [];
  for (const page of pages) {
    const data = page.toJSON();
    assert(page.length <= 6000, "Discord aggregate limit");
    assert(data.fields!.length <= 25, "Discord field count limit");
    for (const field of data.fields!) {
      assert(
        field.name.length <= 256 && field.value.length <= 1024,
        "Discord field length limits"
      );
      if (field.name !== "\u200b")
        values.push(
          ...field.value.split("\n").map((v) => v.replace(/\*\*/g, ""))
        );
    }
  }
  assertEqual(values.length, rows.length, "All entries retained");
  assertEqual(new Set(values).size, rows.length, "No duplicated entries");
  assert(
    rows.every((r) => values.includes(r.minecraftUsername)),
    "All names preserved"
  );
});

test("event response grid rejects invalid question and page selections", () => {
  for (const [question, page] of [
    [3, 1],
    [1, 2],
    [0, 1],
  ]) {
    let thrown = false;
    try {
      eventResponseGrid(event, [entry(1)], question, page);
    } catch {
      thrown = true;
    }
    assert(thrown, "invalid index rejected");
  }
});
