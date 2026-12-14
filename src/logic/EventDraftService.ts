import { EventRequestError } from "./EventRequestError";
import {
  assertCurrentSignupIdentity,
  projectActiveSignupIdentities,
} from "./EventIdentityRefresh";
import { randomUUID } from "crypto";
import type {
  EventDraft,
  EventDraftFormat,
  StandaloneEvent,
} from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import {
  EventDatabase,
  EventTransaction,
  eventTransaction,
  lockEvent,
} from "./EventTransaction";
import {
  EventTeamService,
  isUnfinishedEventDraft,
  queueTeamRoleSync,
  removeWithdrawnMembership,
} from "./EventTeamService";
import {
  balancedDraftCapacities,
  configurationIssue,
  EventDraftContext,
  nextTurn,
  projectEventDraft,
  remaining,
  resolveDraftIdentifier,
  validateCaptains,
  validateDraftOrder,
  validateQuestions,
} from "./EventDraftRules";

export interface StartEventDraft {
  guildId: string;
  eventId: string;
  channelId: string;
  format: EventDraftFormat;
  orderedTeamIds: string[];
  selectedQuestionIds: string[];
  // Bound to the question labels and choices inspected by the organiser.
  expectedFormRevision?: number;
  // Reject team/captain/roster changes that raced the organiser preflight.
  expectedEventRevision?: number;
}

export interface EventDraftControl {
  guildId: string;
  eventId: string;
  runId: string;
  expectedRevision: number;
}

export interface EventDraftPick extends EventDraftControl {
  channelId: string;
  captainDiscordId: string;
  identifier: string;
}

/** The Discord adapter must resolve the configured picking channel, not
 * merely echo the invoking guild. No Discord calls occur in transactions. */
export type PickingChannelGuildResolver = (
  channelId: string
) => Promise<string | null>;

async function loadContext(
  tx: EventTransaction,
  eventId: string,
  state: string
) {
  const teams = await tx.eventTeam.findMany({
    where: {
      eventId,
      OR: [{ deletedAt: null }, { deletedAt: { isSet: false } }],
    },
    select: { id: true, name: true, playingCapacity: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const memberships = await tx.eventTeamMembership.findMany({
    where: { eventId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const roster = await tx.eventSignup.findMany({
    where: { eventId },
    select: {
      id: true,
      discordUserId: true,
      minecraftUsername: true,
      minecraftUUID: true,
      status: true,
    },
    orderBy: [{ queuedAt: "asc" }, { id: "asc" }],
  });
  return {
    teams,
    memberships,
    roster: await projectActiveSignupIdentities(tx, state, roster),
  };
}

function activeEvent(event: StandaloneEvent) {
  if (!["OPEN", "CLOSED"].includes(event.state))
    throw new EventRequestError("This event is not active.");
}

function projection(
  draft: EventDraft,
  context: EventDraftContext,
  event?: StandaloneEvent
) {
  return projectEventDraft(
    draft,
    context,
    isUnfinishedEventDraft(draft.status),
    event
  );
}

export type EventDraftView = ReturnType<typeof projection>;

async function requireOwnership(
  tx: EventTransaction,
  guildId: string,
  draft: EventDraft
) {
  const owner = await tx.eventGuildState.findUnique({ where: { guildId } });
  if (
    !draft.pickingChannelId ||
    owner?.currentEventId !== draft.eventId ||
    owner.activeDraftEventId !== draft.eventId ||
    owner.activeDraftRunId !== draft.runId ||
    owner.activeDraftChannelId !== draft.pickingChannelId
  )
    throw new EventRequestError(
      "This draft does not own the guild picking channel."
    );
  return owner;
}

async function releaseOwnership(
  tx: EventTransaction,
  guildId: string,
  draft: EventDraft
) {
  const owner = await requireOwnership(tx, guildId, draft);
  const result = await tx.eventGuildState.updateMany({
    where: { guildId, revision: owner.revision, activeDraftRunId: draft.runId },
    data: {
      activeDraftEventId: null,
      activeDraftRunId: null,
      activeDraftChannelId: null,
      revision: { increment: 1 },
    },
  });
  if (result.count !== 1)
    throw Object.assign(new Error("Draft ownership changed; retry."), {
      code: "EVENT_CONFLICT",
    });
}

async function controlledDraft(
  tx: EventTransaction,
  control: EventDraftControl
) {
  const event = await lockEvent(tx, control.guildId, control.eventId);
  activeEvent(event);
  const draft = await tx.eventDraft.findUnique({
    where: { eventId: event.id },
  });
  if (
    !draft ||
    draft.runId !== control.runId ||
    draft.revision !== control.expectedRevision
  )
    throw new EventRequestError("Stale draft controls; refresh the draft.");
  if (!isUnfinishedEventDraft(draft.status))
    throw new EventRequestError("This draft is no longer active.");
  await requireOwnership(tx, control.guildId, draft);
  return { event, draft };
}

async function invalidate(
  tx: EventTransaction,
  draft: EventDraft,
  reason: string
) {
  return tx.eventDraft.update({
    where: { id: draft.id },
    data: {
      status: "INVALIDATED",
      invalidationReason: reason,
      revision: { increment: 1 },
    },
  });
}

/** Called under the existing EventService event revision lock, before
 * changing signup status and promoting reserves. The excluded IDs survive
 * rejoining because signup identity is stable across applications. */
export async function withdrawFromEventDraftLocked(
  tx: EventTransaction,
  event: StandaloneEvent,
  signupId: string
) {
  const draft = await tx.eventDraft.findUnique({
    where: { eventId: event.id },
  });
  if (!draft || !isUnfinishedEventDraft(draft.status)) {
    await removeWithdrawnMembership(tx, event.id, signupId);
    return;
  }
  const membership = await tx.eventTeamMembership.findUnique({
    where: { eventId_signupId: { eventId: event.id, signupId } },
  });
  await removeWithdrawnMembership(tx, event.id, signupId);
  const eligible = draft.initialEligibleSignupIds.includes(signupId);
  const captain = membership && membership.kind !== "PLAYER";
  if (!eligible && !captain && !membership) return;
  const excludedSignupIds =
    eligible && !draft.excludedSignupIds.includes(signupId)
      ? [...draft.excludedSignupIds, signupId]
      : draft.excludedSignupIds;
  const context = await loadContext(tx, event.id, event.state);
  const updated = { ...draft, excludedSignupIds };
  const issue = captain
    ? "A captain withdrew from the event."
    : configurationIssue(event, context, updated);
  // Never rewind or reopen an exhausted draft. A withdrawal does not itself
  // consume another turn or grant an immediate replacement pick.
  const status =
    draft.status === "INVALIDATED" || issue
      ? "INVALIDATED"
      : draft.status === "AWAITING_CONFIRMATION" || !nextTurn(context, updated)
        ? "AWAITING_CONFIRMATION"
        : "ACTIVE";
  await tx.eventDraft.update({
    where: { id: draft.id },
    data: {
      excludedSignupIds,
      status,
      invalidationReason: draft.invalidationReason || issue,
      revision: { increment: 1 },
    },
  });
}

export class EventDraftService {
  constructor(private readonly database?: EventDatabase) {}

  private get db() {
    return this.database ?? prismaClient;
  }

  private get teams() {
    return new EventTeamService(this.db);
  }

  /** Package 3 must call this inside normal TeamCommand serialisation, after
   * rejecting an ordinary game draft. The durable guild claim is atomic. */
  async startDraft(
    input: StartEventDraft,
    resolveChannelGuild: PickingChannelGuildResolver
  ) {
    const {
      guildId,
      eventId,
      channelId,
      format,
      orderedTeamIds,
      selectedQuestionIds,
    } = input;
    if (!channelId || (await resolveChannelGuild(channelId)) !== guildId)
      throw new EventRequestError(
        "The configured picking channel must belong to this server."
      );
    if (format !== "STANDARD" && format !== "SNAKE")
      throw new EventRequestError("Invalid draft format.");
    const runId = randomUUID();
    return eventTransaction(this.db, async (tx) => {
      const event = await lockEvent(tx, guildId, eventId);
      activeEvent(event);
      if (
        input.expectedFormRevision !== undefined &&
        event.formRevision !== input.expectedFormRevision
      )
        throw new EventRequestError(
          "The event form changed during draft setup. Review the questions and retry."
        );
      if (
        input.expectedEventRevision !== undefined &&
        event.revision !== input.expectedEventRevision
      )
        throw new EventRequestError(
          "The event changed during draft setup. Review teams and participants and retry."
        );
      if (event.teamsConfirmedAt)
        throw new EventRequestError("Teams have already been confirmed.");
      const previous = await tx.eventDraft.findUnique({ where: { eventId } });
      if (isUnfinishedEventDraft(previous?.status))
        throw new EventRequestError(
          "Finish or cancel the existing draft first."
        );
      const owner = await tx.eventGuildState.findUnique({ where: { guildId } });
      if (!owner || owner.currentEventId !== eventId)
        throw new EventRequestError("This is no longer the current event.");
      if (
        owner.activeDraftEventId ||
        owner.activeDraftRunId ||
        owner.activeDraftChannelId
      )
        throw new EventRequestError(
          "This server already owns an unfinished event draft."
        );
      const context = await loadContext(tx, eventId, event.state);
      validateDraftOrder(
        context.teams.map((t) => t.id),
        orderedTeamIds
      );
      validateQuestions(event, selectedQuestionIds);
      validateCaptains(context);
      if (context.memberships.some((m) => m.kind === "PLAYER"))
        throw new EventRequestError(
          "Remove non-captain assignments before starting the draft."
        );
      const confirmed = context.roster.filter((r) => r.status === "CONFIRMED");
      const nonPlaying = context.memberships.filter(
        (m) => m.kind === "NON_PLAYING_CAPTAIN"
      ).length;
      const capacities = balancedDraftCapacities(
        orderedTeamIds,
        confirmed.length - nonPlaying
      );
      const initialEligibleSignupIds = confirmed
        .filter((r) => !context.memberships.some((m) => m.signupId === r.id))
        .map((r) => r.id);
      for (const team of context.teams) {
        const playingCapacity = capacities.get(team.id)!;
        await tx.eventTeam.update({
          where: { id: team.id },
          data: { playingCapacity },
        });
        team.playingCapacity = playingCapacity;
      }
      const claim = await tx.eventGuildState.updateMany({
        where: { guildId, revision: owner.revision },
        data: {
          activeDraftEventId: eventId,
          activeDraftRunId: runId,
          activeDraftChannelId: channelId,
          revision: { increment: 1 },
        },
      });
      if (claim.count !== 1)
        throw Object.assign(new Error("Draft ownership changed; retry."), {
          code: "EVENT_CONFLICT",
        });
      const data = {
        runId,
        format,
        orderedTeamIds,
        selectedQuestionIds,
        initialEligibleSignupIds,
        excludedSignupIds: [],
        displayMessageIds: [],
        pickingChannelId: channelId,
        cursor: 0,
        pickCount: 0,
        revision: 0,
        invalidationReason: null,
        status: initialEligibleSignupIds.length
          ? ("ACTIVE" as const)
          : ("AWAITING_CONFIRMATION" as const),
      };
      const draft = await tx.eventDraft.upsert({
        where: { eventId },
        create: { eventId, ...data },
        update: data,
      });
      // Normalize the initial cursor past teams already filled by captains.
      const turn = nextTurn(context, draft);
      const current =
        turn && turn.cursor !== draft.cursor
          ? await tx.eventDraft.update({
              where: { id: draft.id },
              data: { cursor: turn.cursor },
            })
          : draft;
      return projection(current, context);
    });
  }

  getDraft(guildId: string, eventId: string) {
    return eventTransaction(this.db, async (tx) => {
      const event = await tx.standaloneEvent.findFirst({
        where: { guildId, id: eventId },
      });
      if (!event)
        throw new EventRequestError("Event not found in this server.");
      const draft = await tx.eventDraft.findUnique({ where: { eventId } });
      return draft
        ? projection(draft, await loadContext(tx, eventId, event.state), event)
        : null;
    });
  }

  /** Keep private answers out of the normal domain projection. Only the
   * presentation adapter receives a consistent snapshot of eligible rows. */
  getDraftDisplay(guildId: string, eventId: string) {
    return eventTransaction(this.db, async (tx) => {
      const event = await tx.standaloneEvent.findFirst({
        where: { guildId, id: eventId },
      });
      if (!event)
        throw new EventRequestError("Event not found in this server.");
      const draft = await tx.eventDraft.findUnique({ where: { eventId } });
      if (!draft) return null;
      if (isUnfinishedEventDraft(draft.status))
        await requireOwnership(tx, guildId, draft);
      const view = projection(
        draft,
        await loadContext(tx, eventId, event.state),
        event
      );
      const roster =
        draft.status === "ACTIVE" &&
        !view.configurationIssue &&
        draft.selectedQuestionIds.length &&
        view.eligiblePlayers.length
          ? await tx.eventSignup.findMany({
              where: {
                eventId,
                id: { in: view.eligiblePlayers.map((row) => row.id) },
              },
              select: {
                id: true,
                status: true,
                answers: true,
                acceptedFormRevision: true,
                draftDisclosureVersion: true,
              },
            })
          : [];
      return { event, view, roster };
    });
  }

  /** Persist display pointers without changing the authoritative turn revision.
   * A stale run cannot overwrite the current run's pointers. */
  async recordDisplayMessages(control: EventDraftControl, ids: string[]) {
    return eventTransaction(this.db, async (tx) => {
      const event = await tx.standaloneEvent.findFirst({
        where: { guildId: control.guildId, id: control.eventId },
        select: { id: true },
      });
      if (!event)
        throw new EventRequestError("Event not found in this server.");
      const updated = await tx.eventDraft.updateMany({
        where: {
          eventId: event.id,
          runId: control.runId,
          revision: control.expectedRevision,
        },
        data: { displayMessageIds: ids },
      });
      return updated.count === 1;
    });
  }

  /** Ordinary game starts must consult the guild claim even if the
   * configured picking channel changes after the event draft starts. */
  getActiveDraftByGuild(guildId: string) {
    return eventTransaction(this.db, async (tx) => {
      const owner = await tx.eventGuildState.findUnique({ where: { guildId } });
      if (!owner?.activeDraftEventId) {
        if (owner?.activeDraftRunId || owner?.activeDraftChannelId)
          throw new EventRequestError("Invalid event draft ownership.");
        return null;
      }
      const event = await tx.standaloneEvent.findFirst({
        where: { guildId, id: owner.activeDraftEventId },
      });
      if (!event) throw new EventRequestError("Invalid event draft ownership.");
      const draft = await tx.eventDraft.findUnique({
        where: { eventId: event.id },
      });
      if (!draft || !isUnfinishedEventDraft(draft.status))
        throw new EventRequestError("Invalid event draft ownership.");
      await requireOwnership(tx, guildId, draft);
      return projection(
        draft,
        await loadContext(tx, event.id, event.state),
        event
      );
    });
  }

  async getActiveDraftByChannel(guildId: string, channelId: string) {
    const view = await this.getActiveDraftByGuild(guildId);
    return view?.draft.pickingChannelId === channelId ? view : null;
  }

  pick(input: EventDraftPick) {
    return eventTransaction(this.db, async (tx) => {
      const { event, draft } = await controlledDraft(tx, input);
      if (draft.pickingChannelId !== input.channelId)
        throw new EventRequestError("Use the event picking channel.");
      if (draft.status !== "ACTIVE")
        throw new EventRequestError("This draft is not accepting picks.");
      const context = await loadContext(tx, event.id, event.state);
      const issue = configurationIssue(event, context, draft);
      if (issue)
        return {
          picked: null,
          ...projection(await invalidate(tx, draft, issue), context),
        };
      const turn = projection(draft, context).nextTurn;
      if (!turn || turn.captainDiscordId !== input.captainDiscordId)
        throw new EventRequestError("It is not your captain turn.");
      const signup = resolveDraftIdentifier(context.roster, input.identifier);
      assertCurrentSignupIdentity(signup);
      if (!remaining(context, draft).some((r) => r.id === signup.id))
        throw new EventRequestError(
          "That player is not eligible for this draft or is already assigned."
        );
      const picked = await this.teams.assignLocked(
        tx,
        event,
        turn.teamId,
        signup.id,
        "PLAYER",
        draft.runId
      );
      context.memberships.push(picked);
      const advanced = {
        ...draft,
        cursor: turn.cursor + 1,
        pickCount: draft.pickCount + 1,
      };
      const next = nextTurn(context, advanced);
      const updated = await tx.eventDraft.update({
        where: { id: draft.id },
        data: {
          cursor: next?.cursor ?? advanced.cursor,
          pickCount: { increment: 1 },
          revision: { increment: 1 },
          status: next ? "ACTIVE" : "AWAITING_CONFIRMATION",
        },
      });
      return { picked, ...projection(updated, context) };
    });
  }

  cancel(control: EventDraftControl) {
    return eventTransaction(this.db, async (tx) => {
      const { event, draft } = await controlledDraft(tx, control);
      const picks = await tx.eventTeamMembership.findMany({
        where: { eventId: event.id, draftRunId: draft.runId },
        select: { signupId: true },
      });
      await tx.eventTeamMembership.deleteMany({
        where: { eventId: event.id, draftRunId: draft.runId },
      });
      await queueTeamRoleSync(
        tx,
        event.id,
        picks.map((m) => m.signupId)
      );
      const cancelled = await tx.eventDraft.update({
        where: { id: draft.id },
        data: { status: "CANCELLED", revision: { increment: 1 } },
      });
      await releaseOwnership(tx, control.guildId, draft);
      return projection(
        cancelled,
        await loadContext(tx, event.id, event.state)
      );
    });
  }

  async confirmTeams(
    guildId: string,
    eventId: string,
    control?: { runId: string; expectedRevision: number },
    expectedEventRevision?: number
  ) {
    if (!control)
      return {
        event: await this.teams.confirm(
          guildId,
          eventId,
          expectedEventRevision
        ),
        draft: null,
      };
    return eventTransaction(this.db, async (tx) => {
      const { event, draft } = await controlledDraft(tx, {
        guildId,
        eventId,
        ...control,
      });
      if (
        expectedEventRevision !== undefined &&
        event.revision !== expectedEventRevision
      )
        throw new EventRequestError(
          "The event changed. Review team confirmation again."
        );
      if (draft.status !== "AWAITING_CONFIRMATION")
        throw new EventRequestError("The draft must be awaiting confirmation.");
      const context = await loadContext(tx, eventId, event.state);
      const issue = configurationIssue(event, context, draft);
      if (issue) return { event, draft: await invalidate(tx, draft, issue) };
      if (nextTurn(context, draft))
        throw new EventRequestError("There are still eligible draft picks.");
      const confirmed = await this.teams.confirmLocked(tx, event);
      const completed = await tx.eventDraft.update({
        where: { id: draft.id },
        data: { status: "COMPLETED", revision: { increment: 1 } },
      });
      await releaseOwnership(tx, guildId, draft);
      return { event: confirmed, draft: completed };
    });
  }
}

export const eventDraftService = new EventDraftService();
