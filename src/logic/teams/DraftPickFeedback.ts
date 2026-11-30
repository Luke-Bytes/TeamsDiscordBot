import type { PlayerInstance } from "../../database/PlayerInstance";
import { escapeIgn } from "../../util/Utils";

export function normalizeDraftIgn(content: string): string {
  return content.trim().replace(/\\_/g, "_").toLowerCase();
}

// At most one insertion, deletion, substitution or adjacent swap.
function oneEditOrSwap(input: string, name: string): boolean {
  if (Math.abs(input.length - name.length) > 1) return false;
  if (input.length > name.length) return oneEditOrSwap(name, input);
  let i = 0;
  while (i < input.length && input[i] === name[i]) i++;
  if (input.length !== name.length) return input.slice(i) === name.slice(i + 1);
  return (
    input.slice(i + 1) === name.slice(i + 1) ||
    (input[i] === name[i + 1] &&
      input[i + 1] === name[i] &&
      input.slice(i + 2) === name.slice(i + 2))
  );
}

const withoutUnderscores = (ign: string) => ign.replace(/_/g, "");

function closeIgn(input: string, name: string): boolean {
  const plainInput = withoutUnderscores(input);
  const plainName = withoutUnderscores(name);
  return (
    oneEditOrSwap(input, name) ||
    (plainInput.length >= 3 &&
      plainName.length >= 3 &&
      oneEditOrSwap(plainInput, plainName))
  );
}

function confidentMatch(input: string, name: string): boolean {
  const plainInput = withoutUnderscores(input);
  const plainName = withoutUnderscores(name);
  return (
    plainInput.length >= 4 &&
    plainName.length >= 4 &&
    (oneEditOrSwap(input, name) || plainInput === plainName)
  );
}

interface DraftPickContext {
  teams: Record<"RED" | "BLUE" | "UNDECIDED", PlayerInstance[]>;
  lateSignups: PlayerInstance[];
  lateDraftable: PlayerInstance[];
  registered: PlayerInstance[];
  vetoTarget?: string;
  latePickingStarted: boolean;
}

export function resolveDraftPickFallback(
  ign: string,
  mentionId: string | undefined,
  pool: PlayerInstance[],
  context: DraftPickContext
): { player: PlayerInstance } | { feedback: string } {
  const {
    teams,
    lateSignups,
    lateDraftable,
    registered,
    vetoTarget,
    latePickingStarted,
  } = context;
  const prefix = "Invalid player pick: ";
  const roster = new Map<string, PlayerInstance>();
  for (const player of [
    ...teams.RED,
    ...teams.BLUE,
    ...teams.UNDECIDED,
    ...lateSignups,
    ...registered,
  ]) {
    if (!roster.has(player.discordSnowflake))
      roster.set(player.discordSnowflake, player);
  }

  const status = (player: PlayerInstance): string | undefined => {
    const id = player.discordSnowflake;
    if (id === vetoTarget) return "is vetoed for this pick.";
    for (const team of ["RED", "BLUE"] as const) {
      if (teams[team].some((p) => p.discordSnowflake === id))
        return player.captain
          ? "is already the " + team + " captain."
          : "has already been drafted to " + team + ".";
    }
    if (lateSignups.some((p) => p.discordSnowflake === id)) {
      if (!lateDraftable.some((p) => p.discordSnowflake === id))
        return !latePickingStarted && lateSignups.length % 2 === 1
          ? "is a late signup waiting for another signup to keep teams even."
          : "is a late signup but is not eligible for this draft.";
      if (teams.UNDECIDED.length)
        return "is a late signup. Pick the remaining regular players first.";
    }
    if (
      !teams.UNDECIDED.some((p) => p.discordSnowflake === id) &&
      !lateDraftable.some((p) => p.discordSnowflake === id)
    )
      return "is registered but is not in the current draft pool. Ask an organiser if they should be included.";
    return undefined;
  };

  const name = (p: PlayerInstance) =>
    "**" + escapeIgn(p.ignUsed ?? "Unknown Player") + "**";
  const players = [...roster.values()];
  const exact = players.find((p) =>
    mentionId
      ? p.discordSnowflake === mentionId
      : p.ignUsed?.toLowerCase() === ign
  );
  if (exact)
    return {
      feedback:
        prefix +
        name(exact) +
        " " +
        (status(exact) ?? "cannot be picked right now."),
    };

  if (!mentionId && /^[a-z0-9_]{3,16}$/.test(ign)) {
    const candidates = players.filter(
      (p) => p.ignUsed && closeIgn(ign, p.ignUsed.toLowerCase())
    );
    // Check the entire registered roster, not just currently eligible players.
    // An unavailable near-match must not cause a different player to be picked.
    if (candidates.length === 1) {
      const candidate = candidates[0];
      const eligible = pool.find(
        (p) => p.discordSnowflake === candidate.discordSnowflake
      );
      if (
        eligible &&
        !status(candidate) &&
        confidentMatch(ign, candidate.ignUsed!.toLowerCase())
      )
        return { player: eligible };
    }

    const suggestions = candidates
      .sort((a, b) => Number(Boolean(status(a))) - Number(Boolean(status(b))))
      .slice(0, 3);
    if (suggestions.length)
      return {
        feedback:
          prefix +
          "Did you mean " +
          suggestions
            .map(
              (p) =>
                name(p) +
                (status(p) ? " (" + status(p)!.slice(0, -1) + ")" : "")
            )
            .join(", ") +
          "? Type an eligible player's exact IGN or @mention them.",
      };
  }

  return {
    feedback:
      prefix +
      (mentionId
        ? "That member is not registered for this game."
        : "No registered player matches that IGN. Check the spelling or @mention the player."),
  };
}
