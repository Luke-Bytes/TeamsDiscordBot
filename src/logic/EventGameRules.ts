import type {
  EventGame,
  EventGameAvailability,
  EventGameColour,
  EventGameOutcome,
  EventGamePlacement,
  EventGamePlayerSnapshot,
  EventGameSide,
  EventGameType,
  EventSignup,
  EventTeam,
  EventTeamMembership,
} from "@prisma/client";
import { EventRequestError } from "./EventRequestError";
import { parseBulkPlayers } from "./EventTeamBulkService";

const fail = (message: string): never => {
  throw new EventRequestError(message);
};
const colours = ["RED", "BLUE", "GREEN", "YELLOW"];
const key = (value: string) => value.trim().normalize("NFC").toLowerCase();

export function gameType(value: string): EventGameType {
  if (value !== "PRACTICE" && value !== "OFFICIAL")
    return fail("Choose PRACTICE or OFFICIAL.");
  return value;
}

export function resolveGameTeam<T extends { id: string; name: string }>(
  value: string,
  teams: T[]
): T {
  const exact = teams.find((t) => t.id === value.trim());
  if (exact) return exact;
  const matches = teams.filter((t) => key(t.name) === key(value));
  if (matches.length !== 1)
    return fail("Unknown or ambiguous event team; use its exact ID.");
  return matches[0];
}

export function parseGameSides(
  input: string,
  teams: Pick<EventTeam, "id" | "name" | "deletedAt">[]
): EventGameSide[] {
  const groups = input.split("|");
  if (groups.length < 2 || groups.length > 4)
    return fail("Enter 2–4 sides, e.g. eggs+meramii|wized+banting.");
  const seen = new Set<string>(),
    usedColours = new Set<string>();
  const live = teams.filter((t) => !t.deletedAt);
  const syntaxKey = (value: string) =>
    key(value).replace(/\s*([+|=])\s*/g, "$1");
  const normalized = syntaxKey(input);
  for (const team of live.filter((t) => /[+|=]/.test(t.name))) {
    const name = syntaxKey(team.name);
    let offset = normalized.indexOf(name);
    while (offset !== -1) {
      const end = offset + name.length;
      if (
        (offset === 0 || /[+|=]/.test(normalized[offset - 1])) &&
        (end === normalized.length || /[+|=]/.test(normalized[end]))
      )
        return fail(
          "A team name contains a side delimiter; use its exact team ID."
        );
      offset = normalized.indexOf(name, offset + 1);
    }
  }
  return groups.map((group, index) => {
    const parts = group.split("=");
    if (parts.length > 2) return fail("Use colour=team+ally|team.");
    const colour = parts.length === 2 ? parts[0].trim().toUpperCase() : null;
    if (colour && (!colours.includes(colour) || usedColours.has(colour)))
      return fail("Use unique RED, BLUE, GREEN or YELLOW colours.");
    if (colour !== null && !colour) return fail("Empty side colour.");
    if (colour) usedColours.add(colour);
    const tokens = parts[parts.length - 1].split("+");
    if (tokens.some((t) => !t.trim()))
      return fail("Empty team or side; use + for allies and | for opponents.");
    const members = tokens.map((token) => {
      const team = resolveGameTeam(token, live);
      if (seen.has(team.id))
        return fail("A team may appear only once per match.");
      seen.add(team.id);
      return { teamId: team.id, name: team.name };
    });
    const id = String.fromCharCode(65 + index);
    return {
      id,
      label: "Side " + id,
      colour: colour as EventGameColour | null,
      teams: members,
    };
  });
}

export function invitedGameTeams(
  game: Pick<EventGame, "invitedTeams" | "sides">
) {
  return game.invitedTeams?.length
    ? game.invitedTeams
    : game.sides.flatMap((s) => s.teams);
}

export function matchFormat(sides: EventGameSide[]) {
  if (!sides.length) return "TBD";
  return sides
    .map((s) => s.teams.length)
    .sort((a, b) => b - a)
    .join("v");
}

export function resolveGameSide(value: string, sides: EventGameSide[]) {
  const matches = sides.filter((s) =>
    [s.id, s.label, s.colour].some((v) => v && key(v) === key(value))
  );
  if (matches.length !== 1)
    return fail("Unknown side; use A–D, Side A–D or its explicit colour.");
  return matches[0].id;
}

export interface ResultInput {
  outcome: EventGameOutcome;
  winner?: string | null;
  placements?: string | null;
  forfeits?: string | null;
  notes?: string | null;
}
export function parseGameResult(sides: EventGameSide[], input: ResultInput) {
  const outcome = input.outcome;
  if (
    !["WIN", "DRAW", "FORFEIT", "VOID", "ABANDONED", "CANCELLED"].includes(
      outcome
    )
  )
    return fail("Invalid outcome.");
  const placements: EventGamePlacement[] = [];
  const seen = new Set<string>();
  if (input.placements != null) {
    const groups = input.placements.split("|");
    const explicit = groups.some((g) => g.includes("="));
    for (const group of groups) {
      const parts = group.split("=");
      if (explicit && (parts.length !== 2 || !/^\d+$/.test(parts[0].trim())))
        return fail(
          "Use all ordered side groups or explicit ranks such as 1=red|3=green."
        );
      const rank = explicit ? Number(parts[0].trim()) : placements.length + 1;
      if (rank < 1 || rank > sides.length)
        return fail("Placement rank is outside the match.");
      for (const token of parts[parts.length - 1].split("+")) {
        const sideId = resolveGameSide(token, sides);
        if (seen.has(sideId)) return fail("Duplicate side in placements.");
        seen.add(sideId);
        placements.push({ sideId, rank });
      }
    }
  }
  placements.sort(
    (a, b) => a.rank - b.rank || a.sideId.localeCompare(b.sideId)
  );
  let nextRank = 1;
  for (const rank of [...new Set(placements.map((p) => p.rank))]) {
    const tied = placements.filter((p) => p.rank === rank).length;
    if (rank < nextRank || rank + tied - 1 > sides.length)
      return fail("Placements contain overlapping or impossible tied ranks.");
    nextRank = rank + tied;
  }
  const first = placements.filter((p) => p.rank === 1);
  let winnerSideId = input.winner ? resolveGameSide(input.winner, sides) : null;
  const forfeitingSideIds =
    input.forfeits == null
      ? []
      : input.forfeits.split("|").map((s) => resolveGameSide(s, sides));
  if (new Set(forfeitingSideIds).size !== forfeitingSideIds.length)
    return fail("Duplicate forfeiting side.");
  if (outcome === "WIN" || outcome === "FORFEIT") {
    if (!winnerSideId && first.length === 1) winnerSideId = first[0].sideId;
    if (
      !winnerSideId ||
      placements.some((p) => p.sideId === winnerSideId && p.rank !== 1) ||
      (first.length && (first.length !== 1 || first[0].sideId !== winnerSideId))
    )
      return fail("A victory needs one consistent winning side.");
    if (
      outcome === "FORFEIT" &&
      (!forfeitingSideIds.length || forfeitingSideIds.includes(winnerSideId))
    )
      return fail(
        "Specify at least one forfeiting side other than the winner."
      );
  } else if (outcome === "DRAW") {
    if (winnerSideId || (placements.length && first.length < 2))
      return fail("Draws cannot have a sole winner or sole first place.");
  } else if (winnerSideId || placements.length)
    return fail("Non-competitive outcomes cannot have winners or placements.");
  if (outcome !== "FORFEIT" && forfeitingSideIds.length)
    return fail("Forfeits require FORFEIT outcome.");
  forfeitingSideIds.sort();
  return {
    outcome,
    winnerSideId,
    placements,
    forfeitingSideIds,
    notes: input.notes?.trim() || null,
  };
}

export function snapshotPlayer(
  row: EventSignup,
  teamId: string,
  sideId: string
): EventGamePlayerSnapshot {
  return {
    signupId: row.id,
    discordUserId: row.discordUserId,
    minecraftUUID: row.minecraftUUID,
    minecraftUsername: row.minecraftUsername,
    teamId,
    sideId,
  };
}
export function eligiblePlayers(
  sides: EventGameSide[],
  roster: EventSignup[],
  memberships: EventTeamMembership[],
  invitedTeamIds: string[] = []
) {
  const bySignup = new Map(
    roster.filter((r) => r.status === "CONFIRMED").map((r) => [r.id, r])
  );
  const teamSides = new Map(
    sides.flatMap((s) => s.teams.map((t) => [t.teamId, s.id] as const))
  );
  return memberships.flatMap((m) => {
    const row = bySignup.get(m.signupId),
      side = teamSides.get(m.teamId);
    return row &&
      (side !== undefined || invitedTeamIds.includes(m.teamId)) &&
      m.kind !== "NON_PLAYING_CAPTAIN"
      ? [snapshotPlayer(row, m.teamId, side ?? "")]
      : [];
  });
}
export function resolveParticipants(
  input: string,
  roster: (EventSignup & { identityIssue?: "missing" | "conflict" })[],
  memberships: EventTeamMembership[],
  teamId: string,
  sideId: string,
  substitute: boolean,
  previous: EventGamePlayerSnapshot[] = []
) {
  const result: EventGamePlayerSnapshot[] = [],
    seen = new Set<string>();
  if (input.trim().toLowerCase() === "none") return result;
  for (const token of parseBulkPlayers(input)) {
    const mention = /^<@!?(\d{17,20})>$/.exec(token);
    const id = mention?.[1] ?? (/^\d{17,20}$/.test(token) ? token : null);
    const saved = previous.find(
      (p) => p.signupId === token || (id !== null && p.discordUserId === id)
    );
    if (saved) {
      if (
        result.some(
          (p) =>
            p.signupId === saved.signupId ||
            p.discordUserId === saved.discordUserId ||
            p.minecraftUUID.toLowerCase() === saved.minecraftUUID.toLowerCase()
        )
      )
        return fail("Duplicate participant.");
      seen.add(saved.signupId);
      result.push(saved);
      continue;
    }
    const exact = roster.filter((r) =>
      id ? r.discordUserId === id : r.id === token
    );
    const matches =
      exact.length || id
        ? exact
        : roster.filter((r) => key(r.minecraftUsername) === key(token));
    if (matches.length !== 1)
      return fail(
        "Unknown or ambiguous participant; use Discord ID or signup ID."
      );
    const row = matches[0],
      membership = memberships.find((m) => m.signupId === row.id);
    if (row.identityIssue)
      return fail("Participant linked identity requires organiser review.");
    if (
      row.status !== "CONFIRMED" ||
      membership?.kind === "NON_PLAYING_CAPTAIN"
    )
      return fail(
        "Actual participants must be confirmed playing-eligible event members."
      );
    if (membership?.teamId !== teamId && !substitute)
      return fail("Non-roster players require substitutions:true.");
    if (
      seen.has(row.id) ||
      result.some(
        (p) =>
          p.discordUserId === row.discordUserId ||
          p.minecraftUUID.toLowerCase() === row.minecraftUUID.toLowerCase()
      )
    )
      return fail("Duplicate participant.");
    seen.add(row.id);
    result.push(snapshotPlayer(row, teamId, sideId));
  }
  return result;
}

export function uniquePlayers(players: EventGamePlayerSnapshot[]) {
  return [...new Map(players.map((p) => [p.discordUserId, p])).values()];
}

export function readiness(
  game: Pick<EventGame, "playersNeeded" | "sidePlayersNeeded">,
  rows: EventGameAvailability[]
) {
  const known = rows.filter((r) => r.verified);
  const available = uniquePlayers(known.flatMap((r) => r.available)).length;
  const eligible = uniquePlayers(rows.flatMap((r) => r.eligible)).length;
  const checks: ("READY" | "NOT READY" | "UNKNOWN")[] = [];
  if (game.playersNeeded != null)
    for (const r of rows)
      checks.push(
        !r.verified
          ? uniquePlayers(r.eligible).length < game.playersNeeded
            ? "NOT READY"
            : "UNKNOWN"
          : uniquePlayers(r.available).length >= game.playersNeeded
            ? "READY"
            : "NOT READY"
      );
  if (game.sidePlayersNeeded != null)
    checks.push(
      available >= game.sidePlayersNeeded
        ? "READY"
        : uniquePlayers([
              ...known.flatMap((r) => r.available),
              ...rows.filter((r) => !r.verified).flatMap((r) => r.eligible),
            ]).length < game.sidePlayersNeeded
          ? "NOT READY"
          : "UNKNOWN"
    );
  return {
    available,
    eligible,
    unknown: known.length !== rows.length,
    readiness: !checks.length
      ? null
      : checks.includes("NOT READY")
        ? "NOT READY"
        : checks.includes("UNKNOWN")
          ? "UNKNOWN"
          : "READY",
  };
}

export function competitive(game: EventGame) {
  return (
    game.status === "COMPLETED" &&
    !!game.result &&
    ["WIN", "DRAW", "FORFEIT"].includes(game.result.outcome)
  );
}
