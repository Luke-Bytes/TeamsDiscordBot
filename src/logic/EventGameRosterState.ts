import type { EventGame, EventGamePlayerSnapshot } from "@prisma/client";
import { EventRequestError } from "./EventRequestError";

export const rosterLockAction = "LOCK_ROSTER";
export const rosterSwapAction = "SWAP_ROSTER";
export const rosterAddAction = "ADD_ROSTER";
export const rosterAssignAction = "ASSIGN_ROSTER_SIDE";

export function rosterLocked(game: EventGame) {
  return (
    game.availabilityStatus === "CLOSED" &&
    game.audit.some((entry) => entry.action === rosterLockAction)
  );
}

export function sameRosterIdentity(
  a: EventGamePlayerSnapshot,
  b: EventGamePlayerSnapshot
) {
  return (
    a.signupId === b.signupId &&
    a.discordUserId === b.discordUserId &&
    a.minecraftUUID.toLowerCase() === b.minecraftUUID.toLowerCase() &&
    a.teamId === b.teamId
  );
}

export function overlaps(
  a: EventGamePlayerSnapshot,
  b: EventGamePlayerSnapshot
) {
  return (
    a.signupId === b.signupId ||
    a.discordUserId === b.discordUserId ||
    a.minecraftUUID.toLowerCase() === b.minecraftUUID.toLowerCase()
  );
}

function snapshot(value: unknown): EventGamePlayerSnapshot {
  const p = value as EventGamePlayerSnapshot;
  if (
    !p ||
    ![
      p.signupId,
      p.discordUserId,
      p.minecraftUUID,
      p.minecraftUsername,
      p.teamId,
    ].every((id) => typeof id === "string" && id.length > 0) ||
    typeof p.sideId !== "string"
  )
    throw new Error("Invalid event game roster checkpoint.");
  return p;
}

export function verifiedRosterTeam(game: EventGame, teamId: string) {
  const rows = game.availability.filter((row) => row.teamId === teamId);
  return rows.length === 1 && rows[0].verified;
}

export function effectiveRoster(game: EventGame) {
  const players: EventGamePlayerSnapshot[] = [];
  for (const row of game.availability.filter((r) => r.verified)) {
    for (const p of row.available) {
      if (
        p.teamId !== row.teamId ||
        players.some((existing) => overlaps(existing, p))
      )
        throw new Error("Conflicting frozen event game roster.");
      players.push(p);
    }
  }
  const assignments = new Map<string, string>();
  for (const entry of game.audit) {
    if (entry.action === "SELECT_SIDES") assignments.clear();
    if (entry.action === rosterAssignAction) {
      const assignment = entry.next as unknown as {
        player: unknown;
        sideId: unknown;
      };
      if (!assignment || typeof assignment.sideId !== "string")
        throw new Error("Invalid event game side assignment.");
      const player = snapshot(assignment.player);
      if (!players.some((p) => sameRosterIdentity(p, player)))
        throw new Error("Conflicting event game side assignment.");
      if (assignment.sideId)
        assignments.set(player.signupId, assignment.sideId);
      else assignments.delete(player.signupId);
      continue;
    }
    if (entry.action === rosterAddAction) {
      if (!Array.isArray(entry.next) || !entry.next.length)
        throw new Error("Invalid event game roster addition.");
      for (const value of entry.next) {
        const player = snapshot(value);
        if (
          !verifiedRosterTeam(game, player.teamId) ||
          players.some((existing) => overlaps(existing, player))
        )
          throw new Error("Conflicting event game roster addition.");
        players.push(player);
      }
      continue;
    }
    if (entry.action !== rosterSwapAction) continue;
    const out = snapshot(entry.previous),
      incoming = snapshot(entry.next);
    const index = players.findIndex((p) => sameRosterIdentity(p, out));
    if (
      index < 0 ||
      out.teamId !== incoming.teamId ||
      players.some((p) => overlaps(p, incoming))
    )
      throw new Error("Conflicting event game roster checkpoint.");
    players[index] = incoming;
    const assigned = assignments.get(out.signupId);
    if (assigned) {
      assignments.delete(out.signupId);
      assignments.set(incoming.signupId, assigned);
    }
  }
  if (
    [...assignments.values()].some((id) => !game.sides.some((s) => s.id === id))
  )
    throw new Error("Invalid event game side assignment.");
  return players.map((p) => ({
    ...p,
    sideId:
      game.sides.find((side) => side.teams.some((t) => t.teamId === p.teamId))
        ?.id ??
      assignments.get(p.signupId) ??
      "",
  }));
}

export function guestRoster(game: EventGame, sideId?: string) {
  if (!rosterLocked(game)) return [];
  const baseTeams = new Set(
    game.sides.flatMap((s) => s.teams.map((t) => t.teamId))
  );
  return effectiveRoster(game).filter(
    (p) =>
      !baseTeams.has(p.teamId) &&
      game.sides.some((s) => s.id === p.sideId) &&
      (!sideId || p.sideId === sideId)
  );
}

/** Whole teams retain their match credit; individually picked guests are
 * recorded under their original team and their actual picked side. */
export function participantTeams(game: EventGame) {
  const base = game.sides.flatMap((s) =>
    s.teams.map((t) => ({ id: t.teamId, name: t.name, sideId: s.id }))
  );
  const guestIds = new Set(guestRoster(game).map((p) => p.teamId));
  return [
    ...base,
    ...(game.invitedTeams ?? [])
      .filter((t) => guestIds.has(t.teamId))
      .map((t) => ({ id: t.teamId, name: t.name, sideId: "" })),
  ];
}

/** Active presentation only: match frozen membership and account, never rewrite snapshots. */
export function currentRosterNames(
  frozen: EventGamePlayerSnapshot[],
  eligible: EventGamePlayerSnapshot[]
) {
  const bySignup = new Map(eligible.map((p) => [p.signupId, p]));
  return frozen.map((p) => {
    const current = bySignup.get(p.signupId);
    return current && sameRosterIdentity(p, current)
      ? { ...p, minecraftUsername: current.minecraftUsername }
      : p;
  });
}

/** A new participation record may reuse frozen evidence, but never change its account. */
export function preserveParticipantIdentity(
  game: EventGame,
  player: EventGamePlayerSnapshot
) {
  const evidence = [
    ...game.participants,
    ...(rosterLocked(game) ? effectiveRoster(game) : []),
    ...(game.availabilityStatus === "CLOSED"
      ? game.availability.flatMap((r) => r.eligible)
      : []),
  ].filter((p) => overlaps(p, player));
  if (
    evidence.some(
      (p) =>
        p.signupId !== player.signupId ||
        p.discordUserId !== player.discordUserId ||
        p.minecraftUUID.toLowerCase() !== player.minecraftUUID.toLowerCase()
    )
  )
    throw new EventRequestError(
      "Participant account conflicts with saved game evidence; organiser review is required."
    );
  const saved = evidence[0];
  return saved
    ? {
        ...player,
        minecraftUUID: saved.minecraftUUID,
        minecraftUsername: saved.minecraftUsername,
      }
    : player;
}

/** Retain existing records in correction selectors even after withdrawal or account correction. */
export function participantChoices(
  game: EventGame,
  teamId: string,
  current: EventGamePlayerSnapshot[]
) {
  const previous = game.participants.filter((p) => p.teamId === teamId);
  return [
    ...previous.map((p) => {
      const match = current.find(
        (c) =>
          c.signupId === p.signupId &&
          c.discordUserId === p.discordUserId &&
          c.minecraftUUID.toLowerCase() === p.minecraftUUID.toLowerCase()
      );
      return match ? { ...p, minecraftUsername: match.minecraftUsername } : p;
    }),
    ...current.filter((p) => !previous.some((saved) => overlaps(saved, p))),
  ];
}

export function rosterAvailability(
  game: EventGame,
  teamId: string,
  eligible: EventGamePlayerSnapshot[],
  users: Set<string> | null
) {
  const roster = effectiveRoster(game);
  const expected = currentRosterNames(
    roster.filter((p) => p.teamId === teamId),
    eligible
  );
  const inconsistent = expected.filter(
    (p) => !eligible.some((e) => sameRosterIdentity(p, e))
  );
  return {
    teamId,
    expected,
    eligible,
    inconsistent,
    verified: users !== null,
    withdrawn:
      users === null
        ? []
        : expected.filter(
            (p) => !inconsistent.includes(p) && !users.has(p.discordUserId)
          ),
    substitutes:
      users === null || !verifiedRosterTeam(game, teamId)
        ? []
        : eligible.filter(
            (p) =>
              p.teamId === teamId &&
              users.has(p.discordUserId) &&
              !roster.some((e) => overlaps(e, p))
          ),
  };
}
