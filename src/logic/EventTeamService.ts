import { EventRequestError } from "./EventRequestError";
import { withEventVoiceMutation } from "./EventVoiceMoveClaim";
import {
  assertCurrentSignupIdentity,
  projectActiveSignupIdentities,
} from "./EventIdentityRefresh";
import { randomUUID } from "crypto";
import type {
  EventDraftStatus,
  EventTeam,
  EventTeamMembershipKind,
  StandaloneEvent,
} from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import {
  EventTransaction,
  eventTransaction,
  lockEvent,
} from "./EventTransaction";

export interface EventTeamInput {
  name: string;
  playingCapacity?: number | null;
}

// Provisioning owns the operation payload and its checkpoint transitions.
export interface EventTeamResourceOperation {
  token: string;
  kind: "PROVISION" | "CLEANUP";
}

export const MAX_EVENT_TEAMS = 16;
export type EventCaptainKind = Exclude<EventTeamMembershipKind, "PLAYER">;

const activeTeam = {
  OR: [{ deletedAt: null }, { deletedAt: { isSet: false } }],
} as const;

export function normalizeEventTeamName(name: string) {
  const display = name.trim().normalize("NFC");
  if (!display || display.length > 100)
    throw new EventRequestError("Team names must contain 1–100 characters.");
  return { name: display, nameKey: display.toLowerCase() };
}

function validateCapacity(capacity: number | null | undefined) {
  if (capacity != null && (!Number.isInteger(capacity) || capacity < 1))
    throw new EventRequestError(
      "Playing capacity must be a positive whole number."
    );
}

export function isUnfinishedEventDraft(
  status: EventDraftStatus | undefined | null
) {
  return (
    status === "ACTIVE" ||
    status === "AWAITING_CONFIRMATION" ||
    status === "INVALIDATED"
  );
}

/** Requires the event revision lock when used to guard writes. */
export async function assertNoActiveEventDraft(
  tx: EventTransaction,
  eventId: string
) {
  const draft = await tx.eventDraft.findUnique({ where: { eventId } });
  if (isUnfinishedEventDraft(draft?.status))
    throw new EventRequestError("Finish or cancel the event draft first.");
}

/** A finish with no live teams retains the original event lifecycle. */
export async function assertEventTeamsReadyToFinish(
  tx: EventTransaction,
  event: StandaloneEvent
) {
  await assertNoActiveEventDraft(tx, event.id);
  if (
    !event.teamsConfirmedAt &&
    (await tx.eventTeam.count({
      where: { eventId: event.id, OR: [...activeTeam.OR] },
    }))
  )
    throw new EventRequestError("Confirm the event teams before finishing.");
}

/** Call within the event-locked transaction; no Discord effects here. */
export async function queueTeamRoleSync(
  tx: EventTransaction,
  eventId: string,
  signupIds: string[]
) {
  if (!signupIds.length) return;
  await tx.eventSignup.updateMany({
    where: { eventId, id: { in: signupIds } },
    data: { teamRoleSyncToken: randomUUID() },
  });
}

/** Call only after acquiring the event revision lock. */
export async function removeWithdrawnMembership(
  tx: EventTransaction,
  eventId: string,
  signupId: string
) {
  const removed = await tx.eventTeamMembership.deleteMany({
    where: { eventId, signupId },
  });
  if (removed.count) await queueTeamRoleSync(tx, eventId, [signupId]);
}

export class EventTeamService {
  constructor(private readonly database?: typeof prismaClient) {}

  private get db() {
    return this.database ?? prismaClient;
  }

  private mutate<T>(
    guildId: string,
    eventId: string,
    work: (tx: EventTransaction, event: StandaloneEvent) => Promise<T>,
    expectedRevision?: number
  ) {
    return withEventVoiceMutation(guildId, eventId, () =>
      eventTransaction(this.db, async (tx) => {
        const event = await lockEvent(tx, guildId, eventId);
        if (
          expectedRevision !== undefined &&
          event.revision !== expectedRevision
        )
          throw new EventRequestError(
            "The event changed. Reopen team management before saving."
          );
        if (!["OPEN", "CLOSED"].includes(event.state))
          throw new EventRequestError(
            "Teams can only be edited in active events."
          );
        await assertNoActiveEventDraft(tx, eventId);
        return work(tx, event);
      })
    );
  }

  private async requireTeam(
    tx: EventTransaction,
    eventId: string,
    teamId: string
  ) {
    const team = await tx.eventTeam.findFirst({
      where: {
        id: teamId,
        eventId,
        OR: [...activeTeam.OR],
      },
    });
    if (!team) throw new EventRequestError("Team not found in this event.");
    return team;
  }

  private async requireUniqueName(
    tx: EventTransaction,
    eventId: string,
    nameKey: string,
    exceptId?: string
  ) {
    const existing = await tx.eventTeam.findUnique({
      where: { eventId_nameKey: { eventId, nameKey } },
    });
    if (!existing || existing.id === exceptId) return;
    if (!existing.deletedAt)
      throw new EventRequestError(
        "A team with that name already exists in this event."
      );
    // Older tombstones may still hold the original normalized key.
    await tx.eventTeam.update({
      where: { id: existing.id },
      data: { nameKey: ` deleted:${existing.id}` },
    });
  }

  async list(guildId: string, eventId: string) {
    const event = await this.db.standaloneEvent.findFirst({
      where: { id: eventId, guildId },
    });
    if (!event) throw new EventRequestError("Event not found in this server.");
    return this.db.eventTeam.findMany({
      where: { eventId, OR: [...activeTeam.OR] },
      include: {
        memberships: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  }

  async create(
    guildId: string,
    eventId: string,
    input: EventTeamInput,
    expectedRevision?: number
  ) {
    const name = normalizeEventTeamName(input.name);
    validateCapacity(input.playingCapacity);
    return this.mutate(
      guildId,
      eventId,
      async (tx, event) => {
        if (event.teamsConfirmedAt)
          throw new EventRequestError("Teams have already been confirmed.");
        if (
          (await tx.eventTeam.count({
            where: { eventId, OR: [...activeTeam.OR] },
          })) >= MAX_EVENT_TEAMS
        )
          throw new EventRequestError(
            `An event can have at most ${MAX_EVENT_TEAMS} teams.`
          );
        await this.requireUniqueName(tx, eventId, name.nameKey);
        return tx.eventTeam.create({
          data: { eventId, ...name, playingCapacity: input.playingCapacity },
        });
      },
      expectedRevision
    );
  }

  async update(
    guildId: string,
    eventId: string,
    teamId: string,
    patch: Partial<EventTeamInput>,
    expectedRevision?: number
  ) {
    const name =
      patch.name === undefined ? undefined : normalizeEventTeamName(patch.name);
    validateCapacity(patch.playingCapacity);
    return this.mutate(
      guildId,
      eventId,
      async (tx, event) => {
        await this.requireTeam(tx, eventId, teamId);
        if (name)
          await this.requireUniqueName(tx, eventId, name.nameKey, teamId);
        if (!event.teamsConfirmedAt && patch.playingCapacity != null) {
          const count = await this.playingCount(tx, eventId, teamId);
          if (count > patch.playingCapacity)
            throw new EventRequestError(
              "Capacity cannot be below the playing member count."
            );
        }
        return tx.eventTeam.update({
          where: { id: teamId },
          data: { ...name, playingCapacity: patch.playingCapacity },
        });
      },
      expectedRevision
    );
  }

  delete(
    guildId: string,
    eventId: string,
    teamId: string,
    expectedRevision?: number
  ) {
    return this.mutate(
      guildId,
      eventId,
      async (tx) => {
        await this.requireTeam(tx, eventId, teamId);
        if (await tx.eventTeamMembership.count({ where: { eventId, teamId } }))
          throw new EventRequestError(
            "Remove or transfer team members before deleting a team."
          );
        return tx.eventTeam.update({
          where: { id: teamId },
          // A leading space cannot occur in a normalized live name key.
          // Keep the display name and all resource ownership on the tombstone.
          data: { deletedAt: new Date(), nameKey: ` deleted:${teamId}` },
        });
      },
      expectedRevision
    );
  }

  private playingCount(tx: EventTransaction, eventId: string, teamId: string) {
    return tx.eventTeamMembership.count({
      where: { eventId, teamId, kind: { not: "NON_PLAYING_CAPTAIN" } },
    });
  }

  private async validateAssignment(
    tx: EventTransaction,
    team: EventTeam,
    signupId: string,
    kind: EventTeamMembershipKind,
    enforceCapacity: boolean
  ) {
    if (!["PLAYER", "PLAYING_CAPTAIN", "NON_PLAYING_CAPTAIN"].includes(kind))
      throw new EventRequestError("Invalid team membership kind.");
    const signup = await tx.eventSignup.findFirst({
      where: { id: signupId, eventId: team.eventId, status: "CONFIRMED" },
    });
    if (!signup)
      throw new EventRequestError(
        "Only confirmed event sign-ups can join teams."
      );
    const [projected] = await projectActiveSignupIdentities(tx, "OPEN", [
      signup,
    ]);
    assertCurrentSignupIdentity(projected);
    if (kind !== "PLAYER") {
      const captain = await tx.eventTeamMembership.findFirst({
        where: {
          eventId: team.eventId,
          teamId: team.id,
          kind: { in: ["PLAYING_CAPTAIN", "NON_PLAYING_CAPTAIN"] },
          NOT: { signupId },
        },
      });
      if (captain)
        throw new EventRequestError("This team already has a captain.");
    }
    if (
      enforceCapacity &&
      kind !== "NON_PLAYING_CAPTAIN" &&
      team.playingCapacity != null
    ) {
      const count = await tx.eventTeamMembership.count({
        where: {
          eventId: team.eventId,
          teamId: team.id,
          kind: { not: "NON_PLAYING_CAPTAIN" },
          NOT: { signupId },
        },
      });
      if (count >= team.playingCapacity)
        throw new EventRequestError("This team is full.");
    }
  }

  assign(
    guildId: string,
    eventId: string,
    teamId: string,
    signupId: string,
    kind: EventTeamMembershipKind = "PLAYER"
  ) {
    return this.mutate(guildId, eventId, (tx, event) =>
      this.assignLocked(tx, event, teamId, signupId, kind)
    );
  }

  /** Package 2: caller must lock this event and validate draft ownership/state/turn. */
  async assignLocked(
    tx: EventTransaction,
    event: StandaloneEvent,
    teamId: string,
    signupId: string,
    kind: EventTeamMembershipKind = "PLAYER",
    draftRunId?: string
  ) {
    if (!["OPEN", "CLOSED"].includes(event.state))
      throw new EventRequestError("Teams can only be edited in active events.");
    const eventId = event.id;
    const team = await this.requireTeam(tx, eventId, teamId);
    const existing = await tx.eventTeamMembership.findUnique({
      where: { eventId_signupId: { eventId, signupId } },
    });
    if (existing)
      throw new EventRequestError("This sign-up already belongs to a team.");
    await this.validateAssignment(
      tx,
      team,
      signupId,
      kind,
      !event.teamsConfirmedAt || !!draftRunId
    );
    const membership = await tx.eventTeamMembership.create({
      data: { eventId, teamId, signupId, kind, draftRunId },
    });
    await queueTeamRoleSync(tx, eventId, [signupId]);
    return membership;
  }

  transfer(
    guildId: string,
    eventId: string,
    signupId: string,
    teamId: string,
    expectedRevision?: number
  ) {
    return this.mutate(
      guildId,
      eventId,
      async (tx, event) => {
        const existing = await tx.eventTeamMembership.findUnique({
          where: { eventId_signupId: { eventId, signupId } },
        });
        if (!existing)
          throw new EventRequestError(
            "This sign-up does not belong to a team."
          );
        const team = await this.requireTeam(tx, eventId, teamId);
        if (existing.teamId === teamId) return existing;
        if (existing.kind !== "PLAYER")
          throw new EventRequestError(
            "Remove the captain assignment before transferring."
          );
        await this.validateAssignment(
          tx,
          team,
          signupId,
          existing.kind,
          !event.teamsConfirmedAt
        );
        const updated = await tx.eventTeamMembership.update({
          where: { id: existing.id },
          data: { teamId },
        });
        await queueTeamRoleSync(tx, eventId, [signupId]);
        return updated;
      },
      expectedRevision
    );
  }

  /** Replace atomically: an outgoing playing captain stays a player;
   * an outgoing non-playing captain leaves the team. */
  setCaptain(
    guildId: string,
    eventId: string,
    teamId: string,
    signupId: string,
    kind: EventCaptainKind = "PLAYING_CAPTAIN",
    expectedRevision?: number
  ) {
    return this.mutate(
      guildId,
      eventId,
      async (tx, event) => {
        if (kind !== "PLAYING_CAPTAIN" && kind !== "NON_PLAYING_CAPTAIN")
          throw new EventRequestError("Invalid captain kind.");
        const team = await this.requireTeam(tx, eventId, teamId);
        const existing = await tx.eventTeamMembership.findUnique({
          where: { eventId_signupId: { eventId, signupId } },
        });
        if (existing && existing.teamId !== teamId)
          throw new EventRequestError(
            "This sign-up already belongs to another team."
          );
        const previous = await tx.eventTeamMembership.findFirst({
          where: {
            eventId,
            teamId,
            kind: { not: "PLAYER" },
            NOT: { signupId },
          },
        });
        if (previous) {
          if (previous.kind === "PLAYING_CAPTAIN")
            await tx.eventTeamMembership.update({
              where: { id: previous.id },
              data: { kind: "PLAYER" },
            });
          else
            await tx.eventTeamMembership.delete({ where: { id: previous.id } });
        }
        // A validation failure rolls back the outgoing captain change too.
        await this.validateAssignment(
          tx,
          team,
          signupId,
          kind,
          !event.teamsConfirmedAt
        );
        const captain = existing
          ? await tx.eventTeamMembership.update({
              where: { id: existing.id },
              data: { kind },
            })
          : await tx.eventTeamMembership.create({
              data: { eventId, teamId, signupId, kind },
            });
        await queueTeamRoleSync(
          tx,
          eventId,
          previous ? [signupId, previous.signupId] : [signupId]
        );
        return captain;
      },
      expectedRevision
    );
  }

  remove(
    guildId: string,
    eventId: string,
    signupId: string,
    expectedRevision?: number
  ) {
    return this.mutate(
      guildId,
      eventId,
      async (tx) => {
        const membership = await tx.eventTeamMembership.findUnique({
          where: { eventId_signupId: { eventId, signupId } },
        });
        if (!membership)
          throw new EventRequestError(
            "This sign-up does not belong to a team."
          );
        await tx.eventTeamMembership.delete({ where: { id: membership.id } });
        await queueTeamRoleSync(tx, eventId, [signupId]);
        return membership;
      },
      expectedRevision
    );
  }

  confirm(guildId: string, eventId: string, expectedRevision?: number) {
    return this.mutate(
      guildId,
      eventId,
      (tx, event) => this.confirmLocked(tx, event),
      expectedRevision
    );
  }

  /** Package 2: caller must hold the event lock and finalize the draft atomically. */
  async confirmLocked(tx: EventTransaction, event: StandaloneEvent) {
    if (!["OPEN", "CLOSED"].includes(event.state))
      throw new EventRequestError("Teams can only be edited in active events.");
    if (event.teamsConfirmedAt) return event;
    const eventId = event.id;
    const teams = await tx.eventTeam.findMany({
      where: { eventId, OR: [...activeTeam.OR] },
      include: { memberships: true },
    });
    if (!teams.length)
      throw new EventRequestError("Create teams before confirming them.");
    const signupIds = teams.flatMap((team) =>
      team.memberships.map((m) => m.signupId)
    );
    const confirmed = await tx.eventSignup.count({
      where: { eventId, id: { in: signupIds }, status: "CONFIRMED" },
    });
    if (
      confirmed !== signupIds.length ||
      teams.some((team) => team.memberships.some((m) => m.eventId !== eventId))
    )
      throw new EventRequestError(
        "Only confirmed event sign-ups can join teams."
      );
    for (const team of teams) {
      if (team.memberships.filter((m) => m.kind !== "PLAYER").length !== 1)
        throw new EventRequestError(
          "Every team must have exactly one captain."
        );
      if (!team.memberships.some((m) => m.kind !== "NON_PLAYING_CAPTAIN"))
        throw new EventRequestError(
          "Every team must have at least one playing member."
        );
    }
    await queueTeamRoleSync(tx, eventId, signupIds);
    return tx.standaloneEvent.update({
      where: { id: eventId },
      data: { teamsConfirmedAt: new Date() },
    });
  }
}

export const eventTeamService = new EventTeamService();
