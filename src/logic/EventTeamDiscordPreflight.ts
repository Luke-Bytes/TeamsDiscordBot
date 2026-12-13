import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits as P,
  type GuildBasedChannel,
  type Role,
} from "discord.js";
import { ConfigManager } from "../ConfigManager";
import {
  channelType,
  management,
  parseCheckpoint,
  requiredPermissions,
  reservedResource,
  resourceFields,
  roleSafetyProblems,
  safeRole,
  teamResources,
  type GuildResources,
  type ResourceIntent,
  type TeamResource,
} from "./EventTeamDiscordResources";
import type { DiscordTeam } from "./EventTeamDiscordState";

export interface EventTeamSyncFailure {
  code: string;
  message: string;
  teamId?: string;
  resource?: TeamResource;
  token?: string;
  retryable: boolean;
}
export interface EventTeamPreflight {
  ok: boolean;
  requiredRoles: number;
  requiredChannels: number;
  failures: EventTeamSyncFailure[];
}
export function failure(
  code: string,
  message: string,
  team?: DiscordTeam,
  resource?: TeamResource,
  token?: string,
  retryable = true
): EventTeamSyncFailure {
  return { code, message, teamId: team?.id, resource, token, retryable };
}
export function uncertain(team: DiscordTeam, intent: ResourceIntent) {
  return failure(
    "UNCERTAIN_CREATION",
    "Creation outcome is uncertain. Inspect the exact audit-log operation before authorising a retry.",
    team,
    intent.resource,
    intent.token,
    false
  );
}
export function ownedIds(teams: DiscordTeam[]) {
  const ids = new Map<string, number>();
  for (const team of teams) {
    for (const resource of teamResources) {
      const id = team[resourceFields[resource]];
      if (id) ids.set(id, (ids.get(id) ?? 0) + 1);
    }
  }
  return ids;
}
export function safeOwnership(id: string, owned: Map<string, number>) {
  return !reservedResource(id) && owned.get(id) === 1;
}
// Manually shared side channels are not owned resources. Accept ordinary
// access grants to multiple live teams from the same event, without adopting,
// editing or deleting those channels. Never exempt a mismatched managed room.
const sharedAccess =
  P.ViewChannel |
  P.ReadMessageHistory |
  P.SendMessages |
  P.Connect |
  P.Speak |
  P.Stream |
  P.UseVAD |
  P.AddReactions |
  P.AttachFiles |
  P.EmbedLinks |
  P.UseExternalEmojis |
  P.UseExternalStickers |
  P.UseApplicationCommands |
  P.SendMessagesInThreads |
  P.UseSoundboard |
  P.UseExternalSounds |
  P.SendVoiceMessages |
  P.SendPolls |
  P.UseEmbeddedActivities |
  P.UseExternalApps;

function manualSharedChannel(
  ctx: GuildResources,
  channel: GuildBasedChannel,
  team: DiscordTeam,
  id: string,
  owned: Map<string, number>,
  teams: DiscordTeam[]
) {
  if (
    channel.guild.id !== ctx.guild.id ||
    (channel.type !== ChannelType.GuildText &&
      channel.type !== ChannelType.GuildVoice) ||
    reservedResource(channel.id) ||
    owned.has(channel.id) ||
    ctx.gameRoomChannelIds.has(channel.id) ||
    team.deletedAt ||
    !["OPEN", "CLOSED"].includes(team.event.state)
  )
    return false;
  const ordinaryGrant = (roleId: string) => {
    const overwrite = channel.permissionOverwrites.cache.get(roleId);
    return (
      overwrite?.type === OverwriteType.Role &&
      overwrite.allow.bitfield !== 0n &&
      (overwrite.allow.bitfield & ~sharedAccess) === 0n
    );
  };
  return (
    ordinaryGrant(id) &&
    teams.some((other) => {
      const otherId = other.discordRoleId;
      const role = otherId && ctx.roles.get(otherId);
      return (
        other.eventId === team.eventId &&
        !other.deletedAt &&
        !!otherId &&
        otherId !== id &&
        !!role &&
        safeOwnership(otherId, owned) &&
        safeRole(ctx, role) &&
        ordinaryGrant(otherId)
      );
    })
  );
}

function unrelatedRoleOverwrites(
  ctx: GuildResources,
  team: DiscordTeam,
  id: string,
  owned: Map<string, number>,
  teams: DiscordTeam[]
) {
  return [...ctx.channels.values()].filter(
    (channel) =>
      channel.id !== team.discordTextChannelId &&
      channel.id !== team.discordVoiceChannelId &&
      !ctx.gameRoomRoles.get(channel.id)?.has(id) &&
      "permissionOverwrites" in channel &&
      channel.permissionOverwrites.cache.has(id) &&
      !manualSharedChannel(ctx, channel, team, id, owned, teams)
  );
}
export function validOrganiser(
  ctx: GuildResources,
  owned: Map<string, number>
) {
  const roles = ConfigManager.getConfig().roles;
  return (
    !!ctx.organiser &&
    ctx.organiser.id === roles.organiserRole &&
    ctx.organiser.id !== ctx.guild.id &&
    !Object.entries(roles).some(
      ([key, id]) => key !== "organiserRole" && id === ctx.organiser?.id
    ) &&
    !owned.has(ctx.organiser.id) &&
    ctx.organiser.guild.id === ctx.guild.id
  );
}
export function validRole(
  ctx: GuildResources,
  team: DiscordTeam,
  role: Role,
  owned: Map<string, number>,
  teams: DiscordTeam[]
) {
  return (
    safeOwnership(role.id, owned) &&
    safeRole(ctx, role) &&
    unrelatedRoleOverwrites(ctx, team, role.id, owned, teams).length === 0
  );
}
export function validChannel(
  ctx: GuildResources,
  resource: "text" | "voice",
  channel: GuildBasedChannel,
  owned: Map<string, number>
) {
  return (
    safeOwnership(channel.id, owned) &&
    channel.guild.id === ctx.guild.id &&
    channel.type === channelType(resource)
  );
}

export function evaluateEventTeamPreflight(
  ctx: GuildResources,
  teams: DiscordTeam[],
  allTeams = teams,
  logRoleDiagnostics = false
): EventTeamPreflight {
  const failures: EventTeamSyncFailure[] = [];
  const owned = ownedIds(allTeams);
  let requiredRoles = 0;
  let requiredChannels = 0;
  let requiredCategorySlots = 0;
  if (!teams.length)
    return { ok: true, requiredRoles, requiredChannels, failures };
  if (
    !ctx.category ||
    ctx.category.id !== ConfigManager.getConfig().channels.eventCategory
  )
    failures.push(
      failure(
        "EVENT_CATEGORY",
        "Configure channels.eventCategory to an existing category in this server."
      )
    );
  if (!validOrganiser(ctx, owned))
    failures.push(
      failure(
        "ORGANISER_ROLE",
        "Configure a valid organiser role in this server."
      )
    );
  if (
    !ctx.bot.permissions.has(requiredPermissions) ||
    (ctx.category &&
      !ctx.category.permissionsFor(ctx.bot)?.has(requiredPermissions))
  )
    failures.push(
      failure(
        "BOT_PERMISSIONS",
        "Bot needs Manage Roles, Manage Channels, View Channel, Read Message History, Send Messages, Connect and Speak in the server and event category."
      )
    );
  const everyone = ctx.roles.get(ctx.guild.id);
  if (!everyone || ctx.bot.roles.highest.comparePositionTo(everyone) <= 0)
    failures.push(
      failure(
        "BOT_ROLE_HIERARCHY",
        "Place the bot role above @everyone so it can manage event team roles."
      )
    );
  for (const team of teams) {
    try {
      const checkpoint = parseCheckpoint(team.resourceOperation);
      if (checkpoint.pending)
        failures.push(uncertain(team, checkpoint.pending));
    } catch {
      failures.push(
        failure(
          "INVALID_CHECKPOINT",
          "Resource checkpoint is unrecognised; investigate before retrying.",
          team,
          undefined,
          undefined,
          false
        )
      );
    }
    const role = team.discordRoleId && ctx.roles.get(team.discordRoleId);
    if (!role) requiredRoles++;
    else if (!validRole(ctx, team, role, owned, allTeams)) {
      const problems = roleSafetyProblems(ctx, role);
      if (owned.get(role.id) !== 1)
        problems.push("Role ownership is duplicated or missing.");
      const unrelated = unrelatedRoleOverwrites(
        ctx,
        team,
        role.id,
        owned,
        allTeams
      );
      if (unrelated.length)
        problems.push(
          `Role has permission overrides in ${unrelated.length} unrelated channel(s). See bot logs after /event team sync.`
        );
      if (logRoleDiagnostics)
        console.warn(
          `event=event.team.role_unsafe ${JSON.stringify({
            teamId: team.id,
            roleId: role.id,
            roleName: role.name,
            problems,
            serverPermissions: role.permissions.toArray(),
            unrelatedChannels: unrelated.map((channel) => ({
              id: channel.id,
              name: channel.name,
              allowed:
                "permissionOverwrites" in channel
                  ? channel.permissionOverwrites.cache
                      .get(role.id)
                      ?.allow.toArray()
                  : undefined,
            })),
          })}`
        );
      failures.push(failure("UNSAFE_ROLE", problems.join(" "), team, "role"));
    }
    for (const resource of ["text", "voice"] as const) {
      const id = team[resourceFields[resource]];
      const channel = id && ctx.channels.get(id);
      if (!channel) {
        requiredChannels++;
        requiredCategorySlots++;
      } else if (!validChannel(ctx, resource, channel, owned)) {
        failures.push(
          failure(
            "UNSAFE_CHANNEL",
            "Owned channel has the wrong type, guild or ownership.",
            team,
            resource
          )
        );
      } else {
        if (channel.parentId !== ctx.category?.id) requiredCategorySlots++;
        if (!channel.permissionsFor(ctx.bot)?.has(management))
          failures.push(
            failure(
              "CHANNEL_PERMISSIONS",
              "Bot cannot manage the owned channel's permission overwrites.",
              team,
              resource
            )
          );
      }
    }
  }
  if (ctx.roles.size + requiredRoles > 250)
    failures.push(
      failure(
        "ROLE_LIMIT",
        "Not enough free server role slots for all event teams."
      )
    );
  if (ctx.channels.size + requiredChannels > 500)
    failures.push(
      failure(
        "CHANNEL_LIMIT",
        "Not enough free server channel slots for all event teams."
      )
    );
  if (
    ctx.category &&
    [...ctx.channels.values()].filter(
      (channel) => channel.parentId === ctx.category?.id
    ).length +
      requiredCategorySlots >
      50
  )
    failures.push(
      failure(
        "CATEGORY_LIMIT",
        "Not enough free channel slots in the event category."
      )
    );
  // Unresolved creation blocks only the affected team; other teams can progress.
  return {
    ok: failures.length === 0,
    requiredRoles,
    requiredChannels,
    failures,
  };
}
