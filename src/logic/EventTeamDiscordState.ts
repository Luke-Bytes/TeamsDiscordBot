import { randomUUID } from "crypto";
import type { EventTeam, Prisma } from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import {
  eventTransaction,
  lockEvent,
  type EventDatabase,
  type EventTransaction,
} from "./EventTransaction";
import { isUnfinishedEventDraft, queueTeamRoleSync } from "./EventTeamService";
import {
  parseCheckpoint,
  resourceFields,
  type ResourceCheckpoint,
  type ResourceIntent,
  type TeamResource,
} from "./EventTeamDiscordResources";

export const teamInclude = {
  event: {
    select: {
      id: true,
      guildId: true,
      state: true,
      teamsConfirmedAt: true,
      draft: { select: { status: true } },
    },
  },
} satisfies Prisma.EventTeamInclude;
export type DiscordTeam = Prisma.EventTeamGetPayload<{
  include: typeof teamInclude;
}>;

export type TeamDesired =
  | "cleanup"
  | "confirmed"
  | "draft"
  | "retained"
  | "none";
export function desiredTeam(
  team: DiscordTeam,
  currentEventId: string | null | undefined
): TeamDesired {
  if (team.deletedAt || team.event.state === "FINISHED") return "cleanup";
  if (
    currentEventId !== team.eventId ||
    !["OPEN", "CLOSED"].includes(team.event.state)
  )
    return "none";
  if (team.event.teamsConfirmedAt) return "confirmed";
  if (isUnfinishedEventDraft(team.event.draft?.status)) return "draft";
  return "retained";
}

function checkpointData(state: ResourceCheckpoint): Prisma.InputJsonValue {
  return {
    version: 1,
    names: { ...state.names },
    ...(state.pending ? { pending: { ...state.pending } } : {}),
  };
}

/** External Discord requests never run inside this transaction. The event lock
 * serializes resource checkpoint changes with confirmation/deletion/renames. */
export class EventTeamDiscordState {
  constructor(private readonly database?: EventDatabase) {}

  get db() {
    return this.database ?? prismaClient;
  }

  list(guildId: string) {
    return this.db.eventTeam.findMany({
      where: { event: { guildId } },
      include: teamInclude,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  }

  async current(guildId: string) {
    return (await this.db.eventGuildState.findUnique({ where: { guildId } }))
      ?.currentEventId;
  }

  get(guildId: string, teamId: string) {
    return this.db.eventTeam.findFirst({
      where: { id: teamId, event: { guildId } },
      include: teamInclude,
    });
  }

  private change<T>(
    team: DiscordTeam,
    work: (
      tx: EventTransaction,
      current: DiscordTeam,
      state: ResourceCheckpoint
    ) => Promise<T>
  ) {
    return eventTransaction(this.db, async (tx) => {
      await lockEvent(tx, team.event.guildId, team.eventId);
      const current = await tx.eventTeam.findFirst({
        where: { id: team.id, eventId: team.eventId },
        include: teamInclude,
      });
      if (!current) throw new Error("Event team disappeared.");
      return work(tx, current, parseCheckpoint(current.resourceOperation));
    });
  }

  private async queueMembers(tx: EventTransaction, team: EventTeam) {
    const members = await tx.eventTeamMembership.findMany({
      where: { teamId: team.id, eventId: team.eventId },
      select: { signupId: true },
    });
    await queueTeamRoleSync(
      tx,
      team.eventId,
      members.map((member) => member.signupId)
    );
  }

  begin(team: DiscordTeam, resource: TeamResource) {
    return this.change(team, async (tx, current, state) => {
      const owner = await tx.eventGuildState.findUnique({
        where: { guildId: team.event.guildId },
      });
      const desired = desiredTeam(current, owner?.currentEventId);
      if (
        state.pending ||
        current[resourceFields[resource]] ||
        (resource !== "role" &&
          (!current.discordRoleId ||
            current.discordRoleId !== team.discordRoleId)) ||
        (desired !== "confirmed" &&
          !(desired === "draft" && resource === "role"))
      )
        return null;
      const intent: ResourceIntent = {
        token: randomUUID(),
        kind: "PROVISION",
        resource,
        name: current.name,
      };
      await tx.eventTeam.update({
        where: { id: team.id },
        data: {
          resourceOperation: checkpointData({ ...state, pending: intent }),
        },
      });
      return intent;
    });
  }

  /** Save even if confirmation, finish or deletion occurred during POST. */
  record(team: DiscordTeam, intent: ResourceIntent, resourceId: string) {
    return this.change(team, async (tx, current, state) => {
      const field = resourceFields[intent.resource];
      if (
        current[field] === resourceId &&
        state.pending?.resource !== intent.resource
      )
        return;
      if (
        state.pending?.token !== intent.token ||
        state.pending.resource !== intent.resource ||
        current[field]
      )
        throw new Error(
          "Resource ownership changed while recording creation; investigate."
        );
      const duplicate = await tx.eventTeam.findFirst({
        where: {
          id: { not: current.id },
          OR: [
            { discordRoleId: resourceId },
            { discordTextChannelId: resourceId },
            { discordVoiceChannelId: resourceId },
          ],
        },
        select: { id: true },
      });
      if (duplicate)
        throw new Error("Resource is already owned by another event team.");
      await tx.eventTeam.update({
        where: { id: team.id },
        data: {
          [field]: resourceId,
          resourceOperation: checkpointData({
            version: 1,
            names: { ...state.names, [intent.resource]: intent.name },
          }),
        },
      });
      if (intent.resource === "role") await this.queueMembers(tx, current);
    });
  }

  clearIntent(team: DiscordTeam, intent: ResourceIntent) {
    return this.change(team, async (tx, current, state) => {
      if (
        state.pending?.token !== intent.token ||
        state.pending.resource !== intent.resource ||
        current[resourceFields[intent.resource]]
      )
        throw new Error("Resource operation changed; refresh before repair.");
      await tx.eventTeam.update({
        where: { id: team.id },
        data: {
          resourceOperation: checkpointData({ version: 1, names: state.names }),
        },
      });
    });
  }

  clearResource(team: DiscordTeam, resource: TeamResource, resourceId: string) {
    return this.change(team, async (tx, current, state) => {
      if (current[resourceFields[resource]] !== resourceId) return;
      if (state.pending?.resource === resource)
        throw new Error("Resource has an unresolved creation operation.");
      const names = { ...state.names };
      delete names[resource];
      await tx.eventTeam.update({
        where: { id: team.id },
        data: {
          [resourceFields[resource]]: null,
          resourceOperation: checkpointData({ ...state, names }),
        },
      });
      if (resource === "role") await this.queueMembers(tx, current);
    });
  }

  recordName(
    team: DiscordTeam,
    resource: TeamResource,
    resourceId: string,
    name: string
  ) {
    return this.change(team, async (tx, current, state) => {
      if (current[resourceFields[resource]] !== resourceId) return;
      await tx.eventTeam.update({
        where: { id: team.id },
        data: {
          resourceOperation: checkpointData({
            ...state,
            names: { ...state.names, [resource]: name },
          }),
        },
      });
    });
  }
}
