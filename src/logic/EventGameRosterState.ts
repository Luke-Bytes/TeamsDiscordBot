import type { EventGame, EventGamePlayerSnapshot } from "@prisma/client";

export const rosterLockAction = "LOCK_ROSTER";
export const rosterSwapAction = "SWAP_ROSTER";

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

function overlaps(a: EventGamePlayerSnapshot, b: EventGamePlayerSnapshot) {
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
  for (const entry of game.audit) {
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
  }
  return players.map((p) => ({
    ...p,
    sideId:
      game.sides.find((side) => side.teams.some((t) => t.teamId === p.teamId))
        ?.id ?? "",
  }));
}

export function rosterAvailability(
  game: EventGame,
  teamId: string,
  eligible: EventGamePlayerSnapshot[],
  users: Set<string> | null
) {
  const roster = effectiveRoster(game);
  const expected = roster
    .filter((p) => p.teamId === teamId)
    .map((p) => {
      const current = eligible.find((e) => sameRosterIdentity(p, e));
      return current
        ? { ...p, minecraftUsername: current.minecraftUsername }
        : p;
    });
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
