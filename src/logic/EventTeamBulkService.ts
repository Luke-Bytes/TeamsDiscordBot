import { EventRequestError } from "./EventRequestError";
import { withEventVoiceMutation } from "./EventVoiceMoveClaim";
import {
  projectActiveSignupIdentities,
  type CurrentSignupIdentity,
} from "./EventIdentityRefresh";
import type {
  EventSignup,
  EventTeam,
  EventTeamMembership,
  StandaloneEvent,
} from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import {
  EventTransaction,
  eventTransaction,
  lockEvent,
} from "./EventTransaction";
import {
  assertNoActiveEventDraft,
  queueTeamRoleSync,
} from "./EventTeamService";

export const MAX_BULK_PLAYERS = 50;
export const MAX_BULK_INPUT = 2000;
type Signup = Pick<
  EventSignup,
  "id" | "discordUserId" | "minecraftUsername" | "status"
> &
  CurrentSignupIdentity;
type Team = Pick<EventTeam, "id" | "name" | "playingCapacity">;
type Membership = Pick<
  EventTeamMembership,
  "id" | "signupId" | "teamId" | "kind"
>;
export interface BulkTeamInput {
  guildId: string;
  eventId: string;
  teamId: string;
  players: string;
  transfer: boolean;
}
export interface BulkTeamEntry {
  signupId: string;
  name: string;
  action: "assign" | "transfer" | "skip";
  previous?: Membership;
  previousTeam?: string;
}
export interface BulkTeamPlan {
  eventTitle: string;
  eventState: string;
  confirmed: boolean;
  team: Team;
  playingBefore: number;
  playingAfter: number;
  entries: BulkTeamEntry[];
  errors: string[];
}

export function parseBulkPlayers(input: string): string[] {
  if (input.length > MAX_BULK_INPUT)
    throw new EventRequestError("Player list is too long.");
  const tokens = input.split(/[\s,;|]+/u).filter(Boolean);
  if (!tokens.length || tokens.length > MAX_BULK_PLAYERS)
    throw new EventRequestError(
      `Enter 1–${MAX_BULK_PLAYERS} Minecraft IGNs or Discord mentions/IDs.`
    );
  return tokens;
}

/** Resolve against the entire event roster before checking status, never
 * silently choose a confirmed row over an ambiguous reserve or withdrawal. */
export function planBulkTeam(
  event: Pick<StandaloneEvent, "title" | "state" | "teamsConfirmedAt">,
  team: Team,
  teams: Team[],
  roster: Signup[],
  memberships: Membership[],
  input: Pick<BulkTeamInput, "players" | "transfer">
): BulkTeamPlan {
  const entries: BulkTeamEntry[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const assigned = new Map(memberships.map((m) => [m.signupId, m]));
  const playingBefore = memberships.filter(
    (m) => m.teamId === team.id && m.kind !== "NON_PLAYING_CAPTAIN"
  ).length;
  for (const token of parseBulkPlayers(input.players)) {
    const mention = /^<@!?(\d{17,20})>$/.exec(token);
    const id = mention?.[1] ?? (/^\d{17,20}$/.test(token) ? token : null);
    const signupId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(
      token
    );
    const matches = roster.filter((r) =>
      id
        ? r.discordUserId === id
        : signupId
          ? r.id === token
          : r.minecraftUsername.toLowerCase() === token.toLowerCase()
    );
    if (matches.length !== 1) {
      errors.push(
        `${token}: ${matches.length ? "ambiguous; use a Discord mention or ID" : "not found in this event"}`
      );
      continue;
    }
    const row = matches[0];
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (row.status !== "CONFIRMED") {
      errors.push(`${row.minecraftUsername}: ${row.status}, not CONFIRMED`);
      continue;
    }
    if (row.identityIssue) {
      errors.push(
        `${row.minecraftUsername}: linked identity ${row.identityIssue}; organiser review required`
      );
      continue;
    }
    const previous = assigned.get(row.id);
    const name = row.minecraftUsername;
    if (!previous) entries.push({ signupId: row.id, name, action: "assign" });
    else if (previous.teamId === team.id)
      entries.push({ signupId: row.id, name, action: "skip", previous });
    else {
      const source = teams.find((t) => t.id === previous.teamId);
      if (!source) errors.push(`${name}: existing team is unavailable`);
      else if (previous.kind !== "PLAYER")
        errors.push(
          `${name}: captain of ${source.name}; cannot bulk-transfer captains`
        );
      else if (!input.transfer)
        errors.push(
          `${name}: already in ${source.name}; use /event team transfer or bulk-assign with transfer:true`
        );
      else
        entries.push({
          signupId: row.id,
          name,
          action: "transfer",
          previous,
          previousTeam: source.name,
        });
    }
  }
  const playingAfter =
    playingBefore + entries.filter((e) => e.action !== "skip").length;
  if (
    !event.teamsConfirmedAt &&
    team.playingCapacity !== null &&
    playingAfter > team.playingCapacity &&
    playingAfter > playingBefore
  )
    errors.push(
      `Team capacity exceeded: ${playingAfter}/${team.playingCapacity} playing members.`
    );
  return {
    eventTitle: event.title,
    eventState: event.state,
    confirmed: !!event.teamsConfirmedAt,
    team,
    playingBefore,
    playingAfter,
    entries,
    errors,
  };
}

export class EventTeamBulkService {
  constructor(private readonly db = prismaClient) {}

  private async plan(
    tx: EventTransaction,
    event: StandaloneEvent,
    input: BulkTeamInput
  ) {
    if (!["OPEN", "CLOSED"].includes(event.state))
      throw new EventRequestError("Teams can only be edited in active events.");
    await assertNoActiveEventDraft(tx, event.id);
    const teams = await tx.eventTeam.findMany({
      where: {
        eventId: event.id,
        OR: [{ deletedAt: null }, { deletedAt: { isSet: false } }],
      },
      select: { id: true, name: true, playingCapacity: true },
    });
    const team = teams.find((t) => t.id === input.teamId);
    if (!team) throw new EventRequestError("Team not found in this event.");
    const roster = await tx.eventSignup.findMany({
      where: { eventId: event.id },
      select: {
        id: true,
        discordUserId: true,
        minecraftUsername: true,
        minecraftUUID: true,
        status: true,
      },
    });
    const memberships = await tx.eventTeamMembership.findMany({
      where: { eventId: event.id },
      select: { id: true, signupId: true, teamId: true, kind: true },
    });
    return planBulkTeam(
      event,
      team,
      teams,
      await projectActiveSignupIdentities(tx, event.state, roster),
      memberships,
      input
    );
  }

  preview(input: BulkTeamInput) {
    return eventTransaction(this.db, async (tx) => {
      const event = await tx.standaloneEvent.findFirst({
        where: { id: input.eventId, guildId: input.guildId },
      });
      if (!event)
        throw new EventRequestError("Event not found in this server.");
      return this.plan(tx, event, input);
    });
  }

  /** Direct organiser assignment uses the same locked validation and writes.
   * Unlike bulk-assign, the normal assign command does not move players. */
  assign(input: Omit<BulkTeamInput, "transfer">) {
    return this.commit({ ...input, transfer: false });
  }

  confirm(
    input: BulkTeamInput,
    expected: BulkTeamPlan,
    expectedRevision?: number
  ) {
    return this.commit(input, expected, expectedRevision);
  }

  private commit(
    input: BulkTeamInput,
    expected?: BulkTeamPlan,
    expectedRevision?: number
  ) {
    return withEventVoiceMutation(input.guildId, input.eventId, () =>
      eventTransaction(this.db, async (tx) => {
        const event = await lockEvent(tx, input.guildId, input.eventId);
        if (
          expectedRevision !== undefined &&
          event.revision !== expectedRevision
        )
          throw new EventRequestError(
            "The event changed. Review the bulk assignment again."
          );
        const plan = await this.plan(tx, event, input);
        if (
          expected &&
          (plan.errors.length ||
            expected.errors.length ||
            JSON.stringify(plan) !== JSON.stringify(expected))
        )
          throw new EventRequestError(
            "Bulk assignment preview is stale or invalid. Run the command again."
          );
        if (plan.errors.length) {
          const details = plan.errors.join("\n");
          throw new EventRequestError(
            "No players assigned. Correct the following errors:\n" +
              (details.length > 1700
                ? details.slice(0, 1700) +
                  "… (more errors; check the remaining players)"
                : details)
          );
        }
        const changed = plan.entries.filter((e) => e.action !== "skip");
        const added = changed.filter((e) => e.action === "assign");
        const moved = changed.filter((e) => e.action === "transfer");
        if (added.length) {
          const result = await tx.eventTeamMembership.createMany({
            data: added.map((e) => ({
              eventId: event.id,
              teamId: input.teamId,
              signupId: e.signupId,
              kind: "PLAYER",
            })),
          });
          if (result.count !== added.length)
            throw new EventRequestError(
              "Team membership changed; run the command again."
            );
        }
        if (moved.length) {
          const result = await tx.eventTeamMembership.updateMany({
            where: {
              eventId: event.id,
              id: { in: moved.map((e) => e.previous!.id) },
              kind: "PLAYER",
            },
            data: { teamId: input.teamId },
          });
          if (result.count !== moved.length)
            throw new EventRequestError(
              "Team membership changed; run the command again."
            );
        }
        await queueTeamRoleSync(
          tx,
          event.id,
          changed.map((e) => e.signupId)
        );
        return {
          assigned: added.length,
          transferred: moved.length,
          skipped: plan.entries.length - changed.length,
        };
      })
    );
  }
}

export const eventTeamBulkService = new EventTeamBulkService();
