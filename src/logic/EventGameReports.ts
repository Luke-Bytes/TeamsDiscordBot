import type {
  EventGame,
  EventGameAvailability,
  EventGameSide,
} from "@prisma/client";
import {
  competitive,
  invitedGameTeams,
  matchFormat,
  readiness,
  uniquePlayers,
} from "./EventGameRules";
import { formatTimestamp } from "../util/Utils";
import { presentationText } from "../util/DiscordPresentation";
import { participantTeams } from "./EventGameRosterState";

const safe = presentationText;
const date = (d: Date | null | undefined) => (d ? d.toISOString() : "Unknown");
const sideLabel = (s: EventGameSide) =>
  safe(s.label) + (s.colour ? " (" + s.colour.toLowerCase() + ")" : "");
const duration = (g: EventGame) =>
  g.actualStartAt && g.actualEndAt
    ? (g.actualEndAt.getTime() - g.actualStartAt.getTime()) / 60000
    : null;
const gameStates: Record<EventGame["status"], string> = {
  SCHEDULED: "Scheduled",
  IN_PROGRESS: "In progress",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
  ABANDONED: "Abandoned",
};

const registrationStates: Record<EventGame["availabilityStatus"], string> = {
  OPEN: "Registration open",
  CLOSING: "Finalising registrations",
  CLOSED: "Registration closed",
  CANCELLED: "Registration cancelled",
};

export function gameHeadline(g: EventGame) {
  return `**${g.type === "PRACTICE" ? "Practice" : "Official"} game #${g.number}${g.title ? " — " + safe(g.title) : ""}** · ${gameStates[g.status]}`;
}

function resultText(g: EventGame): string {
  const result = g.result;
  if (!result) return "";
  const side = (id: string) => {
    const s = g.sides.find((candidate) => candidate.id === id);
    return s ? sideLabel(s) : "Unknown side";
  };
  const outcome = {
    WIN: "Win",
    DRAW: "Draw",
    FORFEIT: "Forfeit",
    VOID: "Void",
    ABANDONED: "Abandoned",
    CANCELLED: "Cancelled",
  }[result.outcome];
  return [
    outcome + (result.winnerSideId ? " — " + side(result.winnerSideId) : ""),
    result.placements.length
      ? result.placements.map((p) => `${p.rank}. ${side(p.sideId)}`).join(", ")
      : "",
    result.forfeitingSideIds.length
      ? "Forfeited: " + result.forfeitingSideIds.map(side).join(", ")
      : "",
    result.notes ? safe(result.notes) : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Ordinary organiser summary. Diagnostic IDs remain available via explicit view. */
export function gameSummary(g: EventGame): string {
  const incomplete = g.deliveries.filter((d) => d.status !== "READY");
  const teams = new Map(invitedGameTeams(g).map((t) => [t.teamId, t.name]));
  const deliveryLabels = {
    READY: "Notified",
    SENT: "Registration reaction missing",
    PENDING: "Not sent",
    SENDING: "Needs verification",
    SKIPPED: "Skipped",
  } as const;
  const result = resultText(g);
  const lines = [
    gameHeadline(g),
    `**Time:** ${formatTimestamp(g.scheduledAt)}`,
    `**Map:** ${safe(g.map)}`,
    g.actualStartAt ? "**Started:** " + formatTimestamp(g.actualStartAt) : "",
    g.actualEndAt ? "**Ended:** " + formatTimestamp(g.actualEndAt) : "",
    g.settings ? "\n**Settings**\n" + safe(g.settings) : "",
    g.sides.length
      ? "\n**Teams**\n" +
        g.sides
          .map(
            (s) =>
              sideLabel(s) + ": " + s.teams.map((t) => safe(t.name)).join(" + ")
          )
          .join("\n")
      : "",
    g.playersNeeded != null
      ? `Players needed per team: ${g.playersNeeded}`
      : "",
    g.sidePlayersNeeded != null
      ? `Players needed per side: ${g.sidePlayersNeeded}`
      : "",
    "\n" + registrationStates[g.availabilityStatus],
    result ? "\n**Result**\n" + result : "",
    g.participationStatus === "PARTIAL"
      ? "Some actual participants are not yet recorded."
      : "",
    g.participationStatus === "COMPLETE"
      ? "Actual participation recorded."
      : "",
    incomplete.length
      ? "\n**Announcements needing attention**\n" +
        incomplete
          .map(
            (d) =>
              safe(teams.get(d.teamId) ?? "Unknown team") +
              ": " +
              deliveryLabels[d.status]
          )
          .join("\n") +
        `\nUse /event-game view game:${g.number} for delivery details.`
      : "",
  ];
  return lines.filter(Boolean).join("\n");
}
export function registeredGameReport(
  g: EventGame,
  rows: EventGameAvailability[],
  locked = false
) {
  // Keep headings on one line so report sections can be paged intact.
  const labelText = (value: string) => safe(value.replace(/\s+/g, " "));
  const heading =
    (locked
      ? "**Effective Locked Roster — Game #"
      : "**Registered Players — Game #") +
    g.number +
    (g.title ? " — " + labelText(g.title) : "") +
    "**";
  if (g.availabilityStatus === "CANCELLED")
    return heading + "\nRegistration cancelled.";
  const verified = rows.filter((r) => r.verified);
  const invited = invitedGameTeams(g);
  const unknown = invited.some(
    (t) => !verified.some((r) => r.teamId === t.teamId)
  );
  const total = uniquePlayers(verified.flatMap((r) => r.available)).length;
  const lines = [
    heading,
    (locked ? "Total locked: " : "Total registered: ") +
      (unknown ? "at least " : "") +
      total,
    ...(g.availabilityStatus === "CLOSED"
      ? [
          locked
            ? g.status === "SCHEDULED"
              ? unknown
                ? "Rosters locked with incomplete information — substitutes open for verified teams only."
                : "Rosters locked — substitutes open."
              : "Saved effective locked roster."
            : "Registration closed — saved list.",
        ]
      : []),
    ...(g.availabilityStatus === "CLOSING"
      ? ["Registration finalisation in progress."]
      : []),
  ];
  const sections = [lines.join("\n")];
  const selected = new Set(
    g.sides.flatMap((s) => s.teams.map((t) => t.teamId))
  );
  const groups = [
    ...g.sides.map((side) => ({
      label: side.colour
        ? side.colour[0] + side.colour.slice(1).toLowerCase()
        : labelText(side.label),
      teams: side.teams,
      sideId: side.id,
    })),
    ...invited
      .filter((team) => !selected.has(team.teamId))
      .map((team) => ({
        label:
          labelText(team.name) +
          (g.sides.length
            ? locked
              ? " — unassigned pool"
              : " — not selected"
            : ""),
        teams: [team],
        sideId: "",
      })),
  ];
  for (const group of groups) {
    const known = group.teams.flatMap((team) =>
      verified.filter((row) => row.teamId === team.teamId)
    );
    const missing = group.teams.filter(
      (team) => !known.some((row) => row.teamId === team.teamId)
    );
    const players = uniquePlayers(
      locked && g.sides.length
        ? verified
            .flatMap((row) => row.available)
            .filter(
              (p) =>
                p.sideId === group.sideId &&
                (group.sideId || group.teams.some((t) => t.teamId === p.teamId))
            )
        : known.flatMap((row) => row.available)
    );
    const count = !known.length
      ? "unknown"
      : (missing.length ? "at least " : "") + players.length;
    const title = "**" + group.label + " (" + count + ")**";
    // Valid Minecraft names need no Markdown escaping inside a code block.
    // Reject malformed legacy values rather than copying a modified name or
    // allowing an injected fence/newline into the roster.
    const names = players
      .map((p) => p.minecraftUsername)
      .filter((name) => /^[a-zA-Z0-9_]{1,16}$/.test(name));
    // Each block fits a Discord message even with its heading. Never split a
    // username or a code fence when the roster needs multiple messages.
    for (let start = 0; start < names.length; start += 80) {
      const chunk = names.slice(start, start + 80);
      sections.push(
        title +
          (names.length > 80
            ? " — Part " + (start / 80 + 1) + "/" + Math.ceil(names.length / 80)
            : "") +
          "\n```\n" +
          chunk.join("\n") +
          "\n```"
      );
    }
    if (!players.length && known.length && !missing.length)
      sections.push(title + "\nNo players registered.");
    if (missing.length) {
      for (const team of missing)
        sections.push(
          title +
            "\nUnable to verify registrations: " +
            labelText(team.name) +
            "."
        );
    }
    if (names.length !== players.length)
      sections.push(
        title +
          "\n" +
          (players.length - names.length) +
          " registered player(s) have invalid saved Minecraft names and are not in the copyable list."
      );
  }
  return sections.join("\n\n");
}

export function availabilityReport(
  g: EventGame,
  rows: EventGameAvailability[]
) {
  if (g.availabilityStatus === "CANCELLED") return "Availability cancelled.";
  if (!rows.length) return "Availability not yet retrieved.";
  const lines = ["**" + registrationStates[g.availabilityStatus] + "**"];
  const selected = new Set(
    g.sides.flatMap((s) => s.teams.map((t) => t.teamId))
  );
  const sections = [
    ...g.sides,
    ...invitedGameTeams(g)
      .filter((t) => !selected.has(t.teamId))
      .map((t) => ({ id: "", label: "", colour: null, teams: [t] })),
  ];
  for (const s of sections) {
    const teamRows = s.teams
      .map((t) => rows.find((r) => r.teamId === t.teamId))
      .filter((r): r is EventGameAvailability => !!r);
    const summary = readiness(
      s.id ? g : { ...g, sidePlayersNeeded: null },
      teamRows
    );
    if (s.id)
      lines.push(
        "**" +
          sideLabel(s) +
          " — " +
          (summary.unknown ? "at least " : "") +
          summary.available +
          "/" +
          summary.eligible +
          (summary.readiness ? " · " + summary.readiness.toLowerCase() : "") +
          "**"
      );
    for (const t of s.teams) {
      const r = rows.find((r) => r.teamId === t.teamId);
      lines.push(
        safe(t.name) +
          (!s.id && g.sides.length ? " (not selected)" : "") +
          ": " +
          (!r?.verified ? "unknown" : r.available.length) +
          "/" +
          (r?.eligible.length ?? "unknown") +
          (!s.id && summary.readiness
            ? " · " + summary.readiness.toLowerCase()
            : "")
      );
      if (r) {
        const available = new Set(r.available.map((p) => p.signupId));
        lines.push(
          "Registered: " +
            (r.verified
              ? r.available.map((p) => safe(p.minecraftUsername)).join(", ") ||
                "None"
              : "Unable to verify")
        );
        const other = r.eligible.filter((p) => !available.has(p.signupId));
        if (other.length)
          lines.push(
            (r.verified ? "Other eligible: " : "Eligible players: ") +
              other.map((p) => safe(p.minecraftUsername)).join(", ")
          );
      }
    }
  }
  const verified = rows.filter((r) => r.verified);
  lines.push(
    "Total unique available: " +
      (verified.length !== rows.length ? "at least " : "") +
      uniquePlayers(verified.flatMap((r) => r.available)).length +
      " / " +
      uniquePlayers(rows.flatMap((r) => r.eligible)).length +
      " eligible."
  );
  return lines.join("\n");
}
export function gameHistorySummary(g: EventGame) {
  const known = g.availability.filter((r) => r.verified);
  const result = resultText(g);
  return [
    gameHeadline(g),
    `**${safe(g.map)}** · ${formatTimestamp(g.scheduledAt)}`,
    g.sides.length
      ? g.sides
          .map(
            (s) =>
              sideLabel(s) + ": " + s.teams.map((t) => safe(t.name)).join(" + ")
          )
          .join("\n")
      : "",
    result ? "**Result:** " + result : "",
    g.settings ? "**Settings:** " + safe(g.settings) : "",
    g.actualStartAt ? "Started: " + formatTimestamp(g.actualStartAt) : "",
    g.actualEndAt ? "Ended: " + formatTimestamp(g.actualEndAt) : "",
    g.availability.length
      ? (known.length !== g.availability.length ? "At least " : "") +
        uniquePlayers(known.flatMap((r) => r.available)).length +
        "/" +
        uniquePlayers(g.availability.flatMap((r) => r.eligible)).length +
        " registered"
      : "",
    g.participationStatus === "PARTIAL"
      ? "Actual participation partly recorded."
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
export function gameView(g: EventGame, rows = g.availability) {
  const lines = [
    gameHeadline(g),
    "Revision: " + g.revision,
    "Scheduled: " + date(g.scheduledAt),
    "Actual start: " + date(g.actualStartAt),
    "Actual end: " + date(g.actualEndAt),
    "Settings: " + safe(g.settings || "None"),
    "Sides: " +
      g.sides
        .map(
          (s) =>
            sideLabel(s) + ": " + s.teams.map((t) => safe(t.name)).join(" + ")
        )
        .join(" | ") +
      (g.sides.length ? "" : "To be decided"),
    "Targets: team " +
      (g.playersNeeded ?? "none") +
      ", side " +
      (g.sidePlayersNeeded ?? "none"),
    "Delivery: " +
      g.deliveries
        .map(
          (d) =>
            safe(
              invitedGameTeams(g).find((t) => t.teamId === d.teamId)?.name ??
                d.teamId
            ) +
            ": " +
            d.status +
            (d.messageId ? " (" + d.messageId + ")" : "") +
            (d.status === "SENDING" ? " [attempt: " + d.attemptId + "]" : "")
        )
        .join("; "),
    g.result
      ? "Result: " +
        g.result.outcome +
        (g.result.winnerSideId ? " — winner " + g.result.winnerSideId : "") +
        (g.result.placements.length
          ? " — placements " +
            g.result.placements.map((p) => p.sideId + "=" + p.rank).join(", ")
          : "") +
        (g.result.forfeitingSideIds.length
          ? " — forfeits " + g.result.forfeitingSideIds.join(", ")
          : "") +
        (g.result.notes ? " — " + safe(g.result.notes) : "") +
        "; recorded " +
        date(g.result.recordedAt)
      : "Result: not recorded",
    "Actual participation: " + g.participationStatus,
  ];
  for (const t of participantTeams(g))
    lines.push(
      safe(t.name) +
        (t.sideId ? "" : " (picked guests)") +
        ": " +
        (g.recordedTeamIds.includes(t.id)
          ? g.participants
              .filter((p) => p.teamId === t.id)
              .map(
                (p) =>
                  safe(p.minecraftUsername) +
                  (t.sideId ? "" : " (" + safe(p.sideId) + ")")
              )
              .join(", ") || "None"
          : "Unknown")
    );
  lines.push(availabilityReport(g, rows));
  if (g.availabilityClosedAt)
    lines.push(
      "Availability finalised: " +
        date(g.availabilityClosedAt) +
        " by " +
        g.availabilityClosedBy
    );
  if (g.audit.length) {
    const last = g.audit[g.audit.length - 1];
    lines.push(
      "Last audited change: " +
        last.action +
        " by " +
        last.actor +
        " at " +
        date(last.at) +
        (last.reason ? " — " + safe(last.reason) : "")
    );
  }
  return lines.join("\n");
}
type Appearance = {
  id: string;
  name: string;
  appearances: number;
  wins: number;
  losses: number;
  draws: number;
  placementSum: number;
  knownPlacements: number;
};
function appearance(map: Map<string, Appearance>, id: string, name: string) {
  let row = map.get(id);
  if (!row) {
    row = {
      id,
      name,
      appearances: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      placementSum: 0,
      knownPlacements: 0,
    };
    map.set(id, row);
  }
  return row;
}
function credit(row: Appearance, g: EventGame, sideId: string) {
  const result = g.result!;
  const rank = result.placements.find((p) => p.sideId === sideId)?.rank;
  row.appearances++;
  if (result.outcome === "DRAW" && (!result.placements.length || rank === 1))
    row.draws++;
  else if (result.winnerSideId === sideId) row.wins++;
  else if (result.outcome === "DRAW" && rank === undefined) {
    /* unknown lower placement/outcome */
  } else row.losses++;
  if (rank !== undefined) {
    row.placementSum += rank;
    row.knownPlacements++;
  }
}
export function gameStatistics(games: EventGame[]) {
  const completed = games.filter(competitive),
    teams = new Map<string, Appearance>(),
    players = new Map<string, Appearance>();
  const maps = new Map<string, number>(),
    formats = new Map<string, number>();
  let totalMinutes = 0,
    knownDurations = 0,
    completeParticipation = 0;
  for (const g of completed) {
    maps.set(g.map, (maps.get(g.map) ?? 0) + 1);
    const format = matchFormat(g.sides);
    formats.set(format, (formats.get(format) ?? 0) + 1);
    const minutes = duration(g);
    if (minutes !== null) {
      knownDurations++;
      totalMinutes += minutes;
    }
    for (const s of g.sides)
      for (const t of s.teams)
        credit(appearance(teams, t.teamId, t.name), g, s.id);
    if (g.participationStatus === "COMPLETE") {
      completeParticipation++;
      for (const p of uniquePlayers(g.participants))
        credit(
          appearance(players, p.discordUserId, p.minecraftUsername),
          g,
          p.sideId
        );
    }
  }
  return {
    matches: completed.length,
    teams: [...teams.values()],
    players: [...players.values()],
    maps,
    formats,
    knownDurations,
    totalMinutes,
    completeParticipation,
  };
}
export function statsText(games: EventGame[]) {
  const s = gameStatistics(games);
  if (!s.matches) return "No completed competitive event games yet.";
  const line = (t: Appearance) =>
    safe(t.name) +
    ": " +
    t.appearances +
    " appearances, " +
    t.wins +
    "W/" +
    t.losses +
    "L/" +
    t.draws +
    "D, win rate " +
    (t.wins + t.losses + t.draws
      ? ((100 * t.wins) / (t.wins + t.losses + t.draws)).toFixed(1) + "%"
      : "unknown") +
    ", avg placement " +
    (t.knownPlacements
      ? (t.placementSum / t.knownPlacements).toFixed(2)
      : "unknown") +
    " (" +
    t.knownPlacements +
    " known)";
  return [
    "Unique competitive matches: " + s.matches,
    "Official: " +
      games.filter((g) => competitive(g) && g.type === "OFFICIAL").length +
      " • Practice: " +
      games.filter((g) => competitive(g) && g.type === "PRACTICE").length,
    "Team appearances: " + s.teams.reduce((sum, t) => sum + t.appearances, 0),
    ...(s.knownDurations
      ? [
          `Average duration: ${(s.totalMinutes / s.knownDurations).toFixed(1)} min (${s.knownDurations} recorded)`,
        ]
      : []),
    "Maps: " + [...s.maps].map(([k, v]) => safe(k) + ": " + v).join(", "),
    "Formats: " + [...s.formats].map(([k, v]) => k + ": " + v).join(", "),
    "\n**Teams**",
    ...s.teams.map(line),
    "\n**Players — complete actual participation only (" +
      s.completeParticipation +
      "/" +
      s.matches +
      " matches)**",
    ...(s.players.length
      ? s.players.map(line)
      : ["No complete player participation records yet."]),
    "Forfeits count as wins/losses; draws credit tied first sides (all sides if no placements). Unknown lower draw placements are not assigned outcomes. Void, abandoned and cancelled games excluded.",
  ].join("\n");
}
function csvCell(value: unknown) {
  let text = value == null ? "" : String(value);
  // Prevent spreadsheet formula injection from organiser-supplied strings.
  if (/^[\s]*[=+\-@]|^[\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
function csv(header: string[], rows: unknown[][]) {
  return (
    [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") +
    "\r\n"
  );
}
export function gameCsv(games: EventGame[]) {
  const matches: unknown[][] = [],
    teams: unknown[][] = [],
    availability: unknown[][] = [],
    participants: unknown[][] = [];
  for (const g of games) {
    matches.push([
      g.id,
      g.number,
      g.type,
      g.title,
      g.status,
      g.scheduledAt.toISOString(),
      g.actualStartAt?.toISOString(),
      g.actualEndAt?.toISOString(),
      duration(g),
      g.map,
      g.settings,
      matchFormat(g.sides),
      g.result?.outcome,
      g.result?.winnerSideId,
      g.result?.notes,
      g.result?.recordedAt.toISOString(),
      g.availabilityStatus,
      g.availabilityClosedAt?.toISOString(),
      g.participationStatus,
      g.playersNeeded,
      g.sidePlayersNeeded,
    ]);
    for (const s of g.sides)
      for (const t of s.teams) {
        const a = g.availability.find((r) => r.teamId === t.teamId);
        teams.push([
          g.id,
          g.number,
          s.id,
          s.label,
          s.colour,
          t.teamId,
          t.name,
          g.result?.placements.find((p) => p.sideId === s.id)?.rank,
          g.result?.forfeitingSideIds.includes(s.id),
          a?.eligible.length,
          a?.verified ? a.available.length : null,
          a?.verified,
          g.recordedTeamIds.includes(t.teamId),
        ]);
      }
    for (const a of g.availability)
      for (const p of a.eligible)
        availability.push([
          g.id,
          g.number,
          p.sideId,
          a.teamId,
          p.signupId,
          p.discordUserId,
          p.minecraftUUID,
          p.minecraftUsername,
          a.verified,
          a.verified
            ? a.available.some((x) => x.signupId === p.signupId)
            : null,
        ]);
    for (const p of g.participants)
      participants.push([
        g.id,
        g.number,
        p.sideId,
        p.teamId,
        p.signupId,
        p.discordUserId,
        p.minecraftUUID,
        p.minecraftUsername,
        g.participationStatus,
      ]);
  }
  return {
    "matches.csv": csv(
      [
        "game_id",
        "number",
        "type",
        "title",
        "status",
        "scheduled_utc",
        "actual_start_utc",
        "actual_end_utc",
        "duration_minutes",
        "map",
        "settings",
        "format",
        "outcome",
        "winner_side",
        "notes",
        "result_recorded_utc",
        "availability_status",
        "availability_closed_utc",
        "participation_status",
        "team_target",
        "side_target",
      ],
      matches
    ),
    "sides-teams.csv": csv(
      [
        "game_id",
        "number",
        "side_id",
        "side_label",
        "colour",
        "team_id",
        "team_name",
        "placement",
        "forfeited",
        "eligible_count",
        "available_count",
        "availability_verified",
        "participants_recorded",
      ],
      teams
    ),
    "availability.csv": csv(
      [
        "game_id",
        "number",
        "side_id",
        "team_id",
        "signup_id",
        "discord_id",
        "minecraft_uuid",
        "ign",
        "verified",
        "available",
      ],
      availability
    ),
    "participants.csv": csv(
      [
        "game_id",
        "number",
        "side_id",
        "team_id",
        "signup_id",
        "discord_id",
        "minecraft_uuid",
        "ign",
        "participation_status",
      ],
      participants
    ),
  };
}
