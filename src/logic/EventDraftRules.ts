import { EventRequestError } from "./EventRequestError";
import type {
  EventDraft,
  EventDraftFormat,
  EventSignup,
  EventTeam,
  EventTeamMembership,
  StandaloneEvent,
} from "@prisma/client";
import { getUserIdFromMention } from "../util/Utils";

export function validateDraftOrder(
  teamIds: readonly string[],
  order: readonly string[]
) {
  if (
    teamIds.length < 2 ||
    teamIds.length > 16 ||
    order.length !== teamIds.length ||
    new Set(teamIds).size !== teamIds.length ||
    new Set(order).size !== order.length ||
    teamIds.some((id) => !order.includes(id))
  )
    throw new EventRequestError(
      "Specify every team exactly once (2–16 teams)."
    );
}

/** Capacities count playing captains but never non-playing captains. */
export function balancedDraftCapacities(
  teamIds: readonly string[],
  playingParticipants: number
): Map<string, number> {
  validateDraftOrder(teamIds, teamIds);
  if (
    !Number.isSafeInteger(playingParticipants) ||
    playingParticipants < teamIds.length
  )
    throw new EventRequestError(
      "Not enough playing participants for every team."
    );
  const base = Math.floor(playingParticipants / teamIds.length);
  const remainder = playingParticipants % teamIds.length;
  return new Map(
    teamIds.map((id, index) => [id, base + Number(index < remainder)])
  );
}

export function draftTeamAt(
  order: readonly string[],
  format: EventDraftFormat,
  cursor: number
): string {
  if (
    !order.length ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    (format !== "STANDARD" && format !== "SNAKE")
  )
    throw new EventRequestError("Invalid draft cursor or format.");
  const round = Math.floor(cursor / order.length);
  const index = cursor % order.length;
  return order[
    format === "SNAKE" && round % 2 ? order.length - 1 - index : index
  ];
}

/** At most one complete cycle, including both directions for snake order. */
export function nextDraftTurn(
  order: readonly string[],
  format: EventDraftFormat,
  cursor: number,
  hasSpace: (teamId: string) => boolean
): { cursor: number; teamId: string } | null {
  const bound = order.length * (format === "SNAKE" ? 2 : 1);
  for (let offset = 0; offset < bound; offset++) {
    const teamId = draftTeamAt(order, format, cursor + offset);
    if (hasSpace(teamId)) return { cursor: cursor + offset, teamId };
  }
  return null;
}

/**
 * Reconstruct spent playing slots from the deterministic turn sequence.
 * A withdrawn pick still spends its original slot, so neither a rewind nor
 * a later replacement pick can compensate for the withdrawal.
 */
export function spentDraftSlots(
  order: readonly string[],
  format: EventDraftFormat,
  capacities: ReadonlyMap<string, number>,
  playingCaptainTeamIds: readonly string[],
  pickCount: number
) {
  const spent = new Map(
    order.map((id) => [id, Number(playingCaptainTeamIds.includes(id))])
  );
  const available = order.reduce(
    (sum, id) => sum + (capacities.get(id) ?? 0) - spent.get(id)!,
    0
  );
  if (
    !Number.isSafeInteger(pickCount) ||
    pickCount < 0 ||
    pickCount > available
  )
    throw new EventRequestError("Invalid persisted draft pick count.");
  let cursor = 0;
  for (let i = 0; i < pickCount; i++) {
    const turn = nextDraftTurn(
      order,
      format,
      cursor,
      (id) => spent.get(id)! < (capacities.get(id) ?? 0)
    );
    if (!turn)
      throw new EventRequestError("Invalid persisted draft turn sequence.");
    spent.set(turn.teamId, spent.get(turn.teamId)! + 1);
    cursor = turn.cursor + 1;
  }
  return { spent, cursor };
}

export interface DraftRosterIdentity {
  id: string;
  discordUserId: string;
  minecraftUsername: string;
  identityIssue?: "missing" | "conflict";
}

/** Match the entire event roster before checking eligibility, so ambiguity
 * cannot silently select a different player just because one is unavailable. */
export function resolveDraftIdentifier<T extends DraftRosterIdentity>(
  roster: readonly T[],
  identifier: string
): T {
  const input = identifier.trim();
  if (!input)
    throw new EventRequestError("Enter a Minecraft IGN or Discord mention.");
  const mention = getUserIdFromMention(input);
  const exact = roster.filter((row) =>
    mention
      ? row.discordUserId === mention
      : row.id === input || row.discordUserId === input
  );
  const matches =
    mention || exact.length
      ? exact
      : roster.filter(
          (row) => row.minecraftUsername.toLowerCase() === input.toLowerCase()
        );
  if (!matches.length)
    throw new EventRequestError("Player not found in this event.");
  if (matches.length !== 1)
    throw new EventRequestError("Ambiguous player; use a Discord mention.");
  return matches[0];
}

export interface EventDraftContext {
  teams: Pick<EventTeam, "id" | "name" | "playingCapacity">[];
  memberships: EventTeamMembership[];
  roster: (Pick<
    EventSignup,
    "id" | "discordUserId" | "minecraftUsername" | "status"
  > & { identityIssue?: "missing" | "conflict" })[];
}

export function validateQuestions(event: StandaloneEvent, selected: string[]) {
  const questions = event.questions as unknown as { id: string }[];
  if (
    new Set(selected).size !== selected.length ||
    selected.some((id) => !questions.some((question) => question.id === id))
  )
    throw new EventRequestError("Select valid, unique event question IDs.");
}

export function validateCaptains(context: EventDraftContext) {
  const { teams, memberships, roster } = context;
  if (
    memberships.some(
      (m) =>
        !teams.some((t) => t.id === m.teamId) ||
        !roster.some((r) => r.id === m.signupId && r.status === "CONFIRMED")
    )
  )
    throw new EventRequestError(
      "Draft membership or captain is no longer valid."
    );
  for (const team of teams) {
    if (
      memberships.filter((m) => m.teamId === team.id && m.kind !== "PLAYER")
        .length !== 1
    )
      throw new EventRequestError(
        "Every team must have exactly one confirmed captain."
      );
  }
}

export function remaining(context: EventDraftContext, draft: EventDraft) {
  const initial = new Set(draft.initialEligibleSignupIds);
  const excluded = new Set(draft.excludedSignupIds);
  const assigned = new Set(context.memberships.map((m) => m.signupId));
  return context.roster.filter(
    (r) =>
      r.status === "CONFIRMED" &&
      initial.has(r.id) &&
      !excluded.has(r.id) &&
      !assigned.has(r.id)
  );
}

function spentSlots(context: EventDraftContext, draft: EventDraft) {
  const capacities = new Map(
    context.teams.map((t) => [t.id, t.playingCapacity ?? 0])
  );
  const captains = context.memberships
    .filter((m) => m.kind === "PLAYING_CAPTAIN")
    .map((m) => m.teamId);
  return spentDraftSlots(
    draft.orderedTeamIds,
    draft.format,
    capacities,
    captains,
    draft.pickCount
  );
}

export function nextTurn(context: EventDraftContext, draft: EventDraft) {
  if (!remaining(context, draft).length) return null;
  const { spent } = spentSlots(context, draft);
  return nextDraftTurn(
    draft.orderedTeamIds,
    draft.format,
    draft.cursor,
    (id) => {
      const team = context.teams.find((t) => t.id === id);
      return !!team?.playingCapacity && spent.get(id)! < team.playingCapacity;
    }
  );
}

export function configurationIssue(
  event: StandaloneEvent,
  context: EventDraftContext,
  draft: EventDraft
) {
  try {
    validateDraftOrder(
      context.teams.map((t) => t.id),
      draft.orderedTeamIds
    );
    validateQuestions(event, draft.selectedQuestionIds);
    validateCaptains(context);
    const initial = new Set(draft.initialEligibleSignupIds);
    const excluded = new Set(draft.excludedSignupIds);
    const playingCaptains = context.memberships.filter(
      (m) => m.kind === "PLAYING_CAPTAIN"
    ).length;
    const capacities = balancedDraftCapacities(
      draft.orderedTeamIds,
      initial.size + playingCaptains
    );
    if (
      initial.size !== draft.initialEligibleSignupIds.length ||
      excluded.size !== draft.excludedSignupIds.length ||
      [...excluded].some((id) => !initial.has(id)) ||
      context.memberships.some(
        (m) => m.kind !== "PLAYER" && initial.has(m.signupId)
      ) ||
      context.teams.some((t) => t.playingCapacity !== capacities.get(t.id)) ||
      context.memberships.some(
        (m) =>
          m.kind === "PLAYER" &&
          (m.draftRunId !== draft.runId ||
            !draft.initialEligibleSignupIds.includes(m.signupId) ||
            draft.excludedSignupIds.includes(m.signupId))
      ) ||
      context.teams.some(
        (t) =>
          context.memberships.filter(
            (m) => m.teamId === t.id && m.kind !== "NON_PLAYING_CAPTAIN"
          ).length > t.playingCapacity!
      ) ||
      !Number.isSafeInteger(draft.cursor) ||
      draft.cursor < 0 ||
      (draft.format !== "STANDARD" && draft.format !== "SNAKE")
    )
      throw new EventRequestError("Essential draft configuration is invalid.");
    const { spent, cursor } = spentSlots(context, draft);
    const scheduled = nextDraftTurn(
      draft.orderedTeamIds,
      draft.format,
      cursor,
      (id) => spent.get(id)! < capacities.get(id)!
    );
    const eligible = remaining(context, draft);
    if (
      (draft.cursor !== cursor && draft.cursor !== scheduled?.cursor) ||
      (eligible.length > 0 &&
        (!scheduled || draft.cursor !== scheduled.cursor)) ||
      context.teams.some(
        (t) =>
          context.memberships.filter(
            (m) => m.teamId === t.id && m.kind !== "NON_PLAYING_CAPTAIN"
          ).length > spent.get(t.id)!
      )
    )
      throw new EventRequestError("Persisted draft turn sequence is invalid.");
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

export function projectEventDraft(
  draft: EventDraft,
  context: EventDraftContext,
  unfinished: boolean,
  event?: StandaloneEvent
) {
  const issue =
    event && unfinished ? configurationIssue(event, context, draft) : null;
  const turn =
    draft.status === "ACTIVE" && !issue ? nextTurn(context, draft) : null;
  const captain =
    turn &&
    context.memberships.find(
      (m) => m.teamId === turn.teamId && m.kind !== "PLAYER"
    );
  return {
    draft,
    configurationIssue: issue ?? null,
    teams: draft.orderedTeamIds.flatMap((id) => {
      const team = context.teams.find((t) => t.id === id);
      return team
        ? [
            {
              ...team,
              memberships: context.memberships.filter((m) => m.teamId === id),
            },
          ]
        : [];
    }),
    roster: context.roster,
    eligiblePlayers: unfinished ? remaining(context, draft) : [],
    nextTurn:
      turn && captain
        ? {
            ...turn,
            captainSignupId: captain.signupId,
            captainDiscordId: context.roster.find(
              (r) => r.id === captain.signupId
            )?.discordUserId,
          }
        : null,
  };
}
