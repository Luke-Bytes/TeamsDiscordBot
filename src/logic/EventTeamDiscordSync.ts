import { randomUUID } from "crypto";
import { ChannelType, PermissionFlagsBits as P, type Client } from "discord.js";
import { prismaClient } from "../database/prismaClient";
import { ConfigManager } from "../ConfigManager";
import { isUnfinishedEventDraft } from "./EventTeamService";
import { discordErrorCode } from "../util/DiscordFailures";
import {
  channelType,
  createTeamResource,
  definitiveCreateFailure,
  eventTeamOverwrites,
  findOperationEvidence,
  loadGuildResources,
  management,
  operationReason,
  parseCheckpoint,
  requiredPermissions,
  reservedResource,
  resourceFields,
  resourceName,
  safeRole,
  sameOverwrites,
  teamResources,
  type CreateTeamResource,
  type GuildResources,
  type ResourceIntent,
  type TeamResource,
} from "./EventTeamDiscordResources";
import {
  desiredTeam,
  EventTeamDiscordState,
  type DiscordTeam,
  type TeamDesired,
} from "./EventTeamDiscordState";
import type { EventDatabase } from "./EventTransaction";
import {
  evaluateEventTeamPreflight,
  failure,
  ownedIds,
  safeOwnership,
  uncertain,
  validChannel,
  validOrganiser,
  validRole,
  type EventTeamPreflight,
  type EventTeamSyncFailure,
} from "./EventTeamDiscordPreflight";
import { syncEventTeamMemberships } from "./EventTeamDiscordMembership";
import {
  verifyEventTeamRoster,
  type EventTeamRosterVerification,
} from "./EventTeamDiscordRosterVerification";

export type {
  EventTeamSyncFailure,
  EventTeamPreflight,
} from "./EventTeamDiscordPreflight";
export { evaluateEventTeamPreflight } from "./EventTeamDiscordPreflight";
export interface EventTeamResourceReadiness {
  teamId: string;
  eventId: string;
  desired: TeamDesired;
  roleReady: boolean;
  textReady: boolean;
  voiceReady: boolean;
  roleId?: string;
  textChannelId?: string;
  voiceChannelId?: string;
}
export interface EventTeamSyncResult {
  eventId?: string;
  databaseConfirmed: boolean | null;
  complete: boolean;
  teams: EventTeamResourceReadiness[];
  pendingMemberships: number | null;
  rosterVerification?: EventTeamRosterVerification;
  failures: EventTeamSyncFailure[];
  uncertainOperations: EventTeamSyncFailure[];
}
export type EventTeamRepair =
  | { token: string; action: "recover"; resourceId: string }
  | { token: string; action: "retry"; investigated: true };

const guildBusy = new Set<string>();
const activeState = (state: string) => ["OPEN", "CLOSED"].includes(state);
class WrongGuild extends Error {}
function unresolvedCheckpoint(team: DiscordTeam) {
  try {
    return !!parseCheckpoint(team.resourceOperation).pending;
  } catch {
    return true;
  }
}

export class EventTeamDiscordSync {
  constructor(
    private readonly database?: EventDatabase,
    private readonly create: CreateTeamResource = createTeamResource
  ) {}

  private get db() {
    return this.database ?? prismaClient;
  }

  private get state() {
    return new EventTeamDiscordState(this.db);
  }

  private async guildResources(client: Client, guildId: string) {
    const guild = await client.guilds.fetch(guildId);
    if (!guild || guild.id !== guildId)
      throw new WrongGuild("Wrong Discord guild.");
    return loadGuildResources(guild, this.db);
  }

  async preflight(
    client: Client,
    guildId: string,
    eventId: string
  ): Promise<EventTeamPreflight> {
    try {
      const [teams, current, event] = await Promise.all([
        this.state.list(guildId),
        this.state.current(guildId),
        this.db.standaloneEvent.findFirst({
          where: { id: eventId, guildId },
          select: { state: true },
        }),
      ]);
      if (!event || !activeState(event.state) || current !== eventId)
        return {
          ok: false,
          requiredRoles: 0,
          requiredChannels: 0,
          failures: [
            failure("EVENT_STATE", "Use the active event in this server."),
          ],
        };
      const live = teams.filter(
        (team) => team.eventId === eventId && !team.deletedAt
      );
      if (!live.length)
        return {
          ok: true,
          requiredRoles: 0,
          requiredChannels: 0,
          failures: [],
        };
      return evaluateEventTeamPreflight(
        await this.guildResources(client, guildId),
        live,
        teams
      );
    } catch (error) {
      return {
        ok: false,
        requiredRoles: 0,
        requiredChannels: 0,
        failures: [
          error instanceof WrongGuild
            ? failure(
                "WRONG_GUILD",
                "Discord guild does not match the event server."
              )
            : failure(
                "PREFLIGHT_FAILED",
                "Could not verify Discord resources or event state. Retry preflight."
              ),
        ],
      };
    }
  }

  private async refreshResource(
    ctx: GuildResources,
    resource: TeamResource,
    id: string
  ): Promise<boolean> {
    try {
      if (resource === "role") {
        const role = await ctx.guild.roles.fetch(id, { force: true });
        if (!role) return false;
        ctx.roles.set(id, role);
      } else {
        const channel = await ctx.guild.channels.fetch(id, { force: true });
        if (!channel) return false;
        ctx.channels.set(id, channel);
      }
      return true;
    } catch (error) {
      if (discordErrorCode(error) === (resource === "role" ? 10011 : 10003))
        return false;
      throw error;
    }
  }

  // A resource can be recorded after the initial inventory was fetched.
  // Never clear an ID solely on the basis of that older inventory.
  private async resourceExists(
    ctx: GuildResources,
    resource: TeamResource,
    id: string
  ) {
    const known =
      resource === "role" ? ctx.roles.has(id) : ctx.channels.has(id);
    return known || this.refreshResource(ctx, resource, id);
  }

  private async record(
    ctx: GuildResources,
    team: DiscordTeam,
    intent: ResourceIntent,
    id: string,
    owned: Map<string, number>
  ) {
    if (reservedResource(id) || owned.has(id))
      throw new Error("Returned resource conflicts with existing ownership.");
    // Commit returned IDs before any further Discord request, even if event ended.
    await this.state.record(team, intent, id);
    owned.set(id, 1);
    // The ID is durable now. A failed lookup is not an uncertain creation.
    try {
      await this.refreshResource(ctx, intent.resource, id);
    } catch {
      /* Next pass verifies the persisted resource. */
    }
  }

  private async recover(
    ctx: GuildResources,
    team: DiscordTeam,
    intent: ResourceIntent,
    owned: Map<string, number>
  ) {
    const evidence = await findOperationEvidence(ctx, team.id, intent);
    if (evidence.length !== 1) return false;
    const id = evidence[0];
    if (!(await this.verifyEvidenceResource(ctx, intent, id))) return false;
    await this.record(ctx, team, intent, id, owned);
    return true;
  }

  private async verifyEvidenceResource(
    ctx: GuildResources,
    intent: ResourceIntent,
    id: string
  ) {
    // An audit-proven resource may already have been deleted. If still present,
    // validate its actual guild/type; a transport error must not imply absence.
    if (!(await this.resourceExists(ctx, intent.resource, id))) return true;
    if (intent.resource === "role")
      return ctx.roles.get(id)?.guild.id === ctx.guild.id;
    const channel = ctx.channels.get(id);
    return (
      channel?.guild.id === ctx.guild.id &&
      channel.type === channelType(intent.resource)
    );
  }

  private async createResource(
    ctx: GuildResources,
    team: DiscordTeam,
    resource: TeamResource,
    owned: Map<string, number>,
    teams: DiscordTeam[],
    failures: EventTeamSyncFailure[]
  ) {
    if (
      !ctx.category ||
      ctx.category.id !== ConfigManager.getConfig().channels.eventCategory ||
      !ctx.organiser ||
      !validOrganiser(ctx, owned) ||
      !ctx.bot.permissions.has(requiredPermissions) ||
      !ctx.category.permissionsFor(ctx.bot)?.has(requiredPermissions)
    ) {
      failures.push(
        failure(
          "PREFLIGHT_CHANGED",
          "Resource preflight is no longer valid. Retry before creating resources.",
          team,
          resource
        )
      );
      return false;
    }
    if (resource !== "role") {
      const role = team.discordRoleId && ctx.roles.get(team.discordRoleId);
      if (!role || !validRole(ctx, team, role, owned, teams)) {
        failures.push(
          failure(
            "UNSAFE_ROLE",
            "Verify the owned team role before creating channels.",
            team,
            resource
          )
        );
        return false;
      }
    }
    const intent = await this.state.begin(team, resource);
    if (!intent) return false;
    let id: string;
    try {
      id = await this.create({
        guild: ctx.guild,
        resource,
        name: resourceName(resource, intent.name),
        reason: operationReason(team.id, intent),
        ...(resource !== "role"
          ? {
              parentId: ctx.category!.id,
              overwrites: eventTeamOverwrites(
                ctx.guild.id,
                team.discordRoleId!,
                ctx.organiser!.id,
                ctx.bot.id,
                resource
              ),
            }
          : {}),
      });
    } catch (error) {
      if (definitiveCreateFailure(error)) {
        try {
          await this.state.clearIntent(team, intent);
          failures.push(
            failure(
              "CREATE_REJECTED",
              `Discord rejected resource creation (code ${discordErrorCode(error)}). Check permissions and limits.`,
              team,
              resource
            )
          );
        } catch {
          failures.push(uncertain(team, intent));
        }
      } else failures.push(uncertain(team, intent));
      return false;
    }
    try {
      await this.record(ctx, team, intent, id, owned);
    } catch {
      failures.push(
        failure(
          "CHECKPOINT_RECORD_PENDING",
          "Discord returned a resource ID but its ownership checkpoint could not be confirmed. Reconcile before any further creation.",
          team,
          resource,
          intent.token
        )
      );
      return false;
    }
    return true;
  }

  private async cleanup(
    ctx: GuildResources,
    team: DiscordTeam,
    owned: Map<string, number>,
    failures: EventTeamSyncFailure[]
  ) {
    for (const resource of ["text", "voice", "role"] as const) {
      const id = team[resourceFields[resource]];
      if (!id) continue;
      try {
        // Cleanup is an explicit terminal lifecycle operation, not drift repair.
        // Recheck exact ownership and terminal state before each destructive call.
        const fresh = await this.state.list(ctx.guild.id);
        const latest = fresh.find((entry) => entry.id === team.id);
        if (
          !latest ||
          latest[resourceFields[resource]] !== id ||
          desiredTeam(latest, undefined) !== "cleanup" ||
          !safeOwnership(id, ownedIds(fresh)) ||
          !safeOwnership(id, owned)
        )
          throw new Error("Cleanup authority or ownership changed.");
        if (resource === "role") {
          const role = (await this.refreshResource(ctx, resource, id))
            ? ctx.roles.get(id)
            : undefined;
          if (role) {
            if (!safeRole(ctx, role))
              throw new Error("Cannot delete an unsafe owned role.");
            // Deleting a role removes it from every member and every channel.
            // Preserve it if it has been repurposed outside its own team rooms.
            const channels = await ctx.guild.channels.fetch();
            if (
              [...channels.values()].some(
                (channel) =>
                  channel &&
                  channel.id !== latest.discordTextChannelId &&
                  channel.id !== latest.discordVoiceChannelId &&
                  "permissionOverwrites" in channel &&
                  channel.permissionOverwrites.cache.has(id)
              )
            ) {
              failures.push(
                failure(
                  "ROLE_CLEANUP_HELD",
                  "Team role is still used by another channel. Review its use before removing the role.",
                  latest,
                  "role",
                  undefined,
                  false
                )
              );
              continue;
            }
            try {
              await role.delete(`Event team cleanup: ${team.id}`);
            } catch (error) {
              if (discordErrorCode(error) !== 10011) throw error;
            }
          }
          ctx.roles.delete(id);
        } else {
          const channel = (await this.refreshResource(ctx, resource, id))
            ? ctx.channels.get(id)
            : undefined;
          if (channel) {
            if (!validChannel(ctx, resource, channel, owned))
              throw new Error("Cannot delete non-team channel.");
            try {
              await channel.delete(`Event team cleanup: ${team.id}`);
            } catch (error) {
              if (discordErrorCode(error) !== 10003) throw error;
            }
          }
          ctx.channels.delete(id);
        }
        await this.state.clearResource(team, resource, id);
        owned.delete(id);
      } catch {
        failures.push(
          failure(
            "CLEANUP_PENDING",
            "Could not delete or acknowledge the owned Discord resource. Cleanup will retry.",
            team,
            resource
          )
        );
      }
    }
  }

  private async ensureKnown(
    ctx: GuildResources,
    team: DiscordTeam,
    resource: TeamResource,
    owned: Map<string, number>,
    teams: DiscordTeam[]
  ) {
    const id = team[resourceFields[resource]];
    if (!id || !safeOwnership(id, owned))
      throw new Error("Resource ownership is invalid.");
    const previous = parseCheckpoint(team.resourceOperation).names[resource];
    const renamed = previous !== undefined && previous !== team.name;
    if (resource === "role") {
      const role = ctx.roles.get(id);
      if (!role || !validRole(ctx, team, role, owned, teams))
        throw new Error("Owned role is not safe to assign.");
      if (renamed)
        await role.setName(
          resourceName(resource, team.name),
          `Event team rename: ${team.id}`
        );
    } else {
      const channel = ctx.channels.get(id);
      if (
        !channel ||
        !validChannel(ctx, resource, channel, owned) ||
        (channel.type !== ChannelType.GuildText &&
          channel.type !== ChannelType.GuildVoice) ||
        !ctx.category ||
        ctx.category.id !== ConfigManager.getConfig().channels.eventCategory ||
        !ctx.organiser ||
        !validOrganiser(ctx, owned) ||
        !team.discordRoleId ||
        !ctx.bot.permissions.has(requiredPermissions) ||
        !ctx.category.permissionsFor(ctx.bot)?.has(requiredPermissions) ||
        !channel.permissionsFor(ctx.bot)?.has(management)
      )
        throw new Error("Cannot verify or manage owned channel.");
      const desired = eventTeamOverwrites(
        ctx.guild.id,
        team.discordRoleId,
        ctx.organiser.id,
        ctx.bot.id,
        resource
      );
      const permissionsChanged = !sameOverwrites(channel, desired);
      const parentChanged = channel.parentId !== ctx.category.id;
      if (permissionsChanged || parentChanged || renamed) {
        await channel.edit({
          ...(permissionsChanged || parentChanged
            ? { permissionOverwrites: desired }
            : {}),
          ...(parentChanged
            ? { parent: ctx.category.id, lockPermissions: false }
            : {}),
          ...(renamed ? { name: resourceName(resource, team.name) } : {}),
          reason: `Event team reconciliation: ${team.id}`,
        });
      }
    }
    if (previous !== team.name)
      await this.state.recordName(team, resource, id, team.name);
  }

  private async syncTeam(
    ctx: GuildResources,
    initial: DiscordTeam,
    currentEventId: string | null | undefined,
    owned: Map<string, number>,
    teams: DiscordTeam[],
    canCreate: boolean,
    failures: EventTeamSyncFailure[]
  ): Promise<EventTeamResourceReadiness> {
    let team = initial;
    let desired = desiredTeam(team, currentEventId);
    const result: EventTeamResourceReadiness = {
      teamId: team.id,
      eventId: team.eventId,
      desired,
      roleReady: false,
      textReady: false,
      voiceReady: false,
    };
    const reload = async () => {
      const current = await this.state.get(ctx.guild.id, team.id);
      if (!current) throw new Error("Team disappeared.");
      team = current;
      desired = desiredTeam(team, await this.state.current(ctx.guild.id));
      result.desired = desired;
    };
    try {
      let checkpoint = parseCheckpoint(team.resourceOperation);
      if (checkpoint.pending) {
        const intent = checkpoint.pending;
        try {
          if (!(await this.recover(ctx, team, intent, owned)))
            failures.push(uncertain(team, intent));
        } catch {
          failures.push(uncertain(team, intent));
        }
        await reload();
        checkpoint = parseCheckpoint(team.resourceOperation);
      }
      if (desired === "cleanup") {
        // Known IDs are independent of an unresolved creation of a different resource.
        await this.cleanup(ctx, team, owned, failures);
        return result;
      }
      if (desired === "none") return result;
      for (const resource of teamResources) {
        await reload();
        if (result.desired === "cleanup") {
          await this.cleanup(ctx, team, owned, failures);
          result.roleReady = result.textReady = result.voiceReady = false;
          return result;
        }
        if (result.desired === "none") return result;
        if (resource !== "role" && result.desired !== "confirmed") continue;
        const id = team[resourceFields[resource]];
        if (id && !safeOwnership(id, owned)) {
          failures.push(
            failure(
              "UNSAFE_OWNERSHIP",
              "Resource conflicts with configured or other team resources.",
              team,
              resource,
              undefined,
              false
            )
          );
          continue;
        }
        const exists = id && (await this.resourceExists(ctx, resource, id));
        if (id && !exists) {
          await this.state.clearResource(team, resource, id);
          owned.delete(id);
          await reload();
        }
        if (!team[resourceFields[resource]]) {
          if (
            parseCheckpoint(team.resourceOperation).pending ||
            !canCreate ||
            (result.desired !== "confirmed" && result.desired !== "draft") ||
            (resource !== "role" && !result.roleReady)
          )
            continue;
          if (
            !(await this.createResource(
              ctx,
              team,
              resource,
              owned,
              teams,
              failures
            ))
          )
            continue;
          await reload();
        }
        if (
          desiredTeam(team, await this.state.current(ctx.guild.id)) ===
          "cleanup"
        ) {
          await this.cleanup(ctx, team, owned, failures);
          result.desired = "cleanup";
          result.roleReady = result.textReady = result.voiceReady = false;
          return result;
        }
        if (
          resource !== "role" &&
          (result.desired !== "confirmed" || !result.roleReady)
        )
          continue;
        try {
          await this.ensureKnown(ctx, team, resource, owned, teams);
          if (resource === "role") {
            result.roleReady = true;
            result.roleId = team.discordRoleId!;
          } else if (resource === "text") {
            result.textReady = true;
            result.textChannelId = team.discordTextChannelId!;
          } else {
            result.voiceReady = true;
            result.voiceChannelId = team.discordVoiceChannelId!;
          }
        } catch {
          failures.push(
            failure(
              "RESOURCE_NOT_READY",
              "Owned resource cannot be safely verified or updated. Check role permissions, hierarchy and channel access.",
              team,
              resource
            )
          );
        }
      }
      await reload();
      if (result.desired === "cleanup") {
        await this.cleanup(ctx, team, owned, failures);
        result.roleReady = result.textReady = result.voiceReady = false;
      }
    } catch {
      failures.push(
        failure(
          "TEAM_SYNC_PENDING",
          "Could not reconcile event team resource state; investigate checkpoint or retry.",
          team
        )
      );
    }
    return result;
  }

  async sync(
    client: Client,
    guildId: string,
    eventId?: string,
    verifyFullRoster = false
  ): Promise<EventTeamSyncResult> {
    const result: EventTeamSyncResult = {
      eventId,
      databaseConfirmed: null,
      complete: false,
      teams: [],
      pendingMemberships: null,
      failures: [],
      uncertainOperations: [],
    };
    if (guildBusy.has(guildId)) {
      result.failures.push(
        failure("SYNC_BUSY", "Event team sync already running; retry shortly.")
      );
      return result;
    }
    guildBusy.add(guildId);
    try {
      const initial = await this.state.list(guildId);
      if (!initial.length && !eventId) {
        result.pendingMemberships = 0;
        result.complete = true;
        return result;
      }
      const current = await this.state.current(guildId);
      const targetId = eventId ?? current ?? undefined;
      result.eventId = targetId;
      if (targetId) {
        const event = await this.db.standaloneEvent.findFirst({
          where: { id: targetId, guildId },
          select: { teamsConfirmedAt: true },
        });
        if (!event) throw new Error("Event not found.");
        result.databaseConfirmed = !!event.teamsConfirmedAt;
      }
      if (!initial.length) {
        result.pendingMemberships = 0;
        result.complete = true;
        return result;
      }
      const relevant = initial.filter((team) => {
        const desired = desiredTeam(team, current);
        return (
          desired === "confirmed" ||
          desired === "draft" ||
          unresolvedCheckpoint(team) ||
          teamResources.some((resource) => !!team[resourceFields[resource]])
        );
      });
      if (!relevant.length) {
        // No owned or uncertain role exists. A later creation/confirmation
        // queues a fresh token; only acknowledge the versions read here.
        const where = {
          event: { guildId },
          teamRoleSyncToken: { not: null, isSet: true },
        } as const;
        const pending = await this.db.eventSignup.findMany({
          where,
          select: { id: true, teamRoleSyncToken: true },
        });
        const fresh = await this.state.list(guildId);
        const freshCurrent = await this.state.current(guildId);
        if (
          fresh.some((team) => {
            const desired = desiredTeam(team, freshCurrent);
            return (
              desired === "confirmed" ||
              desired === "draft" ||
              unresolvedCheckpoint(team) ||
              teamResources.some((resource) => !!team[resourceFields[resource]])
            );
          })
        ) {
          result.failures.push(
            failure(
              "STATE_CHANGED",
              "Event team state changed during reconciliation; retry."
            )
          );
          result.pendingMemberships = await this.db.eventSignup.count({
            where,
          });
          return result;
        }
        if (pending.length)
          await this.db.eventSignup.updateMany({
            where: {
              OR: pending.map((row) => ({
                id: row.id,
                teamRoleSyncToken: row.teamRoleSyncToken,
              })),
            },
            data: { teamRoleSyncToken: null },
          });
        result.pendingMemberships = await this.db.eventSignup.count({ where });
        result.complete = result.pendingMemberships === 0;
        return result;
      }
      const ctx = await this.guildResources(client, guildId);
      const owned = ownedIds(initial);
      const live = initial.filter(
        (team) =>
          team.eventId === current &&
          !team.deletedAt &&
          ["confirmed", "draft"].includes(desiredTeam(team, current))
      );
      const preflight = evaluateEventTeamPreflight(
        ctx,
        live,
        initial,
        verifyFullRoster
      );
      const globalFailures = preflight.failures.filter(
        (issue) => !issue.teamId
      );
      result.failures.push(...globalFailures);
      for (const team of relevant) {
        const teamIssues = preflight.failures.filter(
          (issue) =>
            issue.teamId === team.id && issue.code !== "UNCERTAIN_CREATION"
        );
        result.failures.push(...teamIssues);
        const readiness = await this.syncTeam(
          ctx,
          team,
          current,
          owned,
          initial,
          live.some((entry) => entry.id === team.id) &&
            !globalFailures.length &&
            !teamIssues.length,
          result.failures
        );
        result.teams.push(readiness);
      }
      const updated = await this.state.list(guildId);
      const ready = new Set(
        updated.flatMap((team) => {
          const row = result.teams.find((entry) => entry.teamId === team.id);
          return row?.desired === "confirmed" &&
            row.roleReady &&
            row.textReady &&
            row.voiceReady &&
            team.discordRoleId &&
            row.roleId === team.discordRoleId &&
            row.textChannelId === team.discordTextChannelId &&
            row.voiceChannelId === team.discordVoiceChannelId
            ? [team.discordRoleId]
            : [];
        })
      );
      result.pendingMemberships = await syncEventTeamMemberships(
        this.db,
        this.state,
        ctx,
        updated,
        ready,
        result.failures,
        verifyFullRoster
      );
      // Checkpoint state is authoritative even if an exception occurred after writing it.
      for (const team of updated) {
        try {
          const pending = parseCheckpoint(team.resourceOperation).pending;
          if (pending)
            result.uncertainOperations.push(uncertain(team, pending));
        } catch {
          result.uncertainOperations.push(
            failure(
              "INVALID_CHECKPOINT",
              "Unrecognised resource checkpoint; investigate.",
              team,
              undefined,
              undefined,
              false
            )
          );
        }
      }
      if (targetId) {
        const event = await this.db.standaloneEvent.findFirst({
          where: { id: targetId, guildId },
          select: { teamsConfirmedAt: true },
        });
        result.databaseConfirmed = !!event?.teamsConfirmedAt;
      }
      const finalTeams = await this.state.list(guildId);
      const finalCurrent = await this.state.current(guildId);
      const resourcesReady = finalTeams.every((team) => {
        const desired = desiredTeam(team, finalCurrent);
        if (unresolvedCheckpoint(team)) return false;
        if (desired === "cleanup")
          return teamResources.every(
            (resource) => !team[resourceFields[resource]]
          );
        const row = result.teams.find((entry) => entry.teamId === team.id);
        if (desired === "confirmed")
          return (
            !!row &&
            row.desired === desired &&
            row.roleReady &&
            row.textReady &&
            row.voiceReady &&
            row.roleId === team.discordRoleId &&
            row.textChannelId === team.discordTextChannelId &&
            row.voiceChannelId === team.discordVoiceChannelId
          );
        if (desired === "draft")
          return (
            !!row &&
            row.desired === desired &&
            row.roleReady &&
            row.roleId === team.discordRoleId
          );
        return true;
      });
      if (
        !resourcesReady &&
        !result.failures.length &&
        !result.uncertainOperations.length
      )
        result.failures.push(
          failure(
            "STATE_CHANGED",
            "Event team resources are not yet fully reconciled; retry."
          )
        );
      if (verifyFullRoster && targetId) {
        try {
          result.rosterVerification = await verifyEventTeamRoster(
            this.db,
            this.state,
            ctx.guild,
            targetId
          );
          if (
            result.rosterVerification &&
            result.rosterVerification.verified !==
              result.rosterVerification.expected
          )
            result.failures.push(
              failure(
                "ROSTER_INCOMPLETE",
                "Not every saved team assignment was verified in Discord."
              )
            );
        } catch {
          result.failures.push(
            failure(
              "ROSTER_VERIFICATION_FAILED",
              "Could not verify a stable roster after synchronization. Retry."
            )
          );
        }
      }
      result.complete =
        resourcesReady &&
        !result.failures.length &&
        !result.uncertainOperations.length &&
        result.pendingMemberships === 0;
    } catch {
      result.failures.push(
        failure(
          "SYNC_FAILED",
          "Could not verify event team reconciliation; retry."
        )
      );
    } finally {
      guildBusy.delete(guildId);
    }
    return result;
  }

  async ensureDraftRoles(
    client: Client,
    guildId: string,
    eventId: string
  ): Promise<EventTeamSyncResult> {
    // Only a durably started draft makes new roles desired. A call before
    // start/cancel must not be reported as a successful draft provisioning.
    try {
      const event = await this.db.standaloneEvent.findFirst({
        where: { id: eventId, guildId },
        select: {
          state: true,
          teamsConfirmedAt: true,
          draft: { select: { status: true } },
        },
      });
      if (
        event &&
        activeState(event.state) &&
        !event.teamsConfirmedAt &&
        isUnfinishedEventDraft(event.draft?.status)
      )
        return this.sync(client, guildId, eventId);
      return {
        eventId,
        databaseConfirmed: event ? !!event.teamsConfirmedAt : null,
        complete: false,
        teams: [],
        pendingMemberships: null,
        failures: [
          failure(
            "DRAFT_NOT_ACTIVE",
            "Start the event draft before provisioning its roles."
          ),
        ],
        uncertainOperations: [],
      };
    } catch {
      return {
        eventId,
        databaseConfirmed: null,
        complete: false,
        teams: [],
        pendingMemberships: null,
        failures: [
          failure(
            "DRAFT_STATE_UNKNOWN",
            "Could not verify the persisted event draft."
          ),
        ],
        uncertainOperations: [],
      };
    }
  }

  async repair(
    client: Client,
    guildId: string,
    eventId: string,
    teamId: string,
    repair: EventTeamRepair
  ) {
    if (guildBusy.has(guildId))
      throw new Error("Sync in progress; investigate after it settles.");
    guildBusy.add(guildId);
    try {
      const team = await this.state.get(guildId, teamId);
      if (!team || team.eventId !== eventId)
        throw new Error("Team not found in this event.");
      const pending = parseCheckpoint(team.resourceOperation).pending;
      if (!pending || pending.token !== repair.token)
        throw new Error("Stale resource operation.");
      const ctx = await this.guildResources(client, guildId);
      // An unavailable audit log is not evidence that creation did not occur.
      if (!ctx.bot.permissions.has(P.ViewAuditLog))
        throw new Error(
          "View Audit Log is required to investigate uncertain event team creation."
        );
      const evidence = await findOperationEvidence(ctx, team.id, pending);
      if (repair.action === "recover") {
        if (
          evidence.length !== 1 ||
          evidence[0] !== repair.resourceId ||
          !(await this.verifyEvidenceResource(ctx, pending, repair.resourceId))
        )
          throw new Error(
            "No unique exact audit-log evidence for that resource."
          );
        await this.record(
          ctx,
          team,
          pending,
          repair.resourceId,
          ownedIds(await this.state.list(guildId))
        );
      } else {
        if (repair.investigated !== true || evidence.length)
          throw new Error(
            "Investigate the exact operation before authorising retry; audit evidence must be resolved first."
          );
        await this.state.clearIntent(team, pending);
      }
    } finally {
      guildBusy.delete(guildId);
    }
    return this.sync(client, guildId, eventId);
  }
}

export const eventTeamDiscordSync = new EventTeamDiscordSync();
export const preflightEventTeams = (
  client: Client,
  guildId: string,
  eventId: string
) => eventTeamDiscordSync.preflight(client, guildId, eventId);
export const ensureDraftRoles = (
  client: Client,
  guildId: string,
  eventId: string
) => eventTeamDiscordSync.ensureDraftRoles(client, guildId, eventId);
export const syncEventTeams = (
  client: Client,
  guildId: string,
  eventId?: string,
  verifyFullRoster = false
) => eventTeamDiscordSync.sync(client, guildId, eventId, verifyFullRoster);
export const repairEventTeamResource = (
  client: Client,
  guildId: string,
  eventId: string,
  teamId: string,
  repair: EventTeamRepair
) => eventTeamDiscordSync.repair(client, guildId, eventId, teamId, repair);

/** Rejoin work is independent of the optional participant role. */
export async function queueReturningEventTeamMember(
  guildId: string,
  userId: string
) {
  await prismaClient.eventSignup.updateMany({
    where: {
      discordUserId: userId,
      event: { guildId },
      teamMemberships: { some: {} },
    },
    data: { teamRoleSyncToken: randomUUID() },
  });
}
