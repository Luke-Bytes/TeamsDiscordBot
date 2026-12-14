import {
  AuditLogEvent,
  ChannelType,
  Guild,
  OverwriteType,
  PermissionFlagsBits as P,
  REST,
  Routes,
  type CategoryChannel,
  type GuildBasedChannel,
  type GuildMember,
  type Role,
} from "discord.js";
import { ConfigManager } from "../ConfigManager";
import { attachDiscordRateLimitLogging } from "../util/DiscordRateLimitLog";
import { discordErrorCode } from "../util/DiscordFailures";
import { prismaClient } from "../database/prismaClient";
import {
  gameRooms,
  roomAuditAction,
  roomOverwrites,
} from "./EventGameRoomState";

export const resourceFields = {
  role: "discordRoleId",
  text: "discordTextChannelId",
  voice: "discordVoiceChannelId",
} as const;
export type TeamResource = keyof typeof resourceFields;
export const teamResources = ["role", "text", "voice"] as const;

export interface ResourceIntent {
  token: string;
  kind: "PROVISION";
  resource: TeamResource;
  name: string; // domain name at the time of creation
}
export interface ResourceCheckpoint {
  version: 1;
  names: Partial<Record<TeamResource, string>>;
  pending?: ResourceIntent;
}

export function parseCheckpoint(value: unknown): ResourceCheckpoint {
  if (value == null) return { version: 1, names: {} };
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error(
      "Invalid resource checkpoint; investigate before retrying."
    );
  const state = value as ResourceCheckpoint;
  if (
    state.version !== 1 ||
    !state.names ||
    typeof state.names !== "object" ||
    Array.isArray(state.names) ||
    Object.entries(state.names).some(
      ([key, name]) =>
        !teamResources.includes(key as TeamResource) || typeof name !== "string"
    ) ||
    (state.pending !== undefined &&
      (!state.pending ||
        state.pending.kind !== "PROVISION" ||
        !teamResources.includes(state.pending.resource) ||
        typeof state.pending.token !== "string" ||
        !state.pending.token ||
        typeof state.pending.name !== "string"))
  )
    throw new Error(
      "Unrecognised resource checkpoint; investigate before retrying."
    );
  return state;
}

export function resourceName(resource: TeamResource, name: string) {
  if (resource !== "text") return name;
  return (
    name
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 100) || "event-team"
  );
}

export function operationReason(teamId: string, intent: ResourceIntent) {
  return `event-team:${teamId}:${intent.resource}:${intent.token}`;
}

export function definitiveCreateFailure(error: unknown) {
  // The retry-free creation transport never resubmits an ambiguous POST.
  const status = (error as { status?: number } | null)?.status;
  return (
    typeof discordErrorCode(error) === "number" &&
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

export type TeamOverwrite = {
  id: string;
  type: OverwriteType;
  allow: bigint;
  deny: bigint;
};
const textAccess = P.ViewChannel | P.ReadMessageHistory | P.SendMessages;
const voiceAccess = P.ViewChannel | P.Connect | P.Speak;
export const management = P.ManageChannels | P.ManageRoles;
export const requiredPermissions = management | textAccess | voiceAccess;

/** No category overwrites are copied, including member-specific grants.
 * Administrator and server owner bypass Discord overwrites by design. */
export function eventTeamOverwrites(
  guildId: string,
  teamRoleId: string,
  organiserRoleId: string,
  botId: string,
  resource: "text" | "voice"
): TeamOverwrite[] {
  const text = resource === "text";
  const access = text ? textAccess : voiceAccess | textAccess;
  return [
    {
      id: guildId,
      type: OverwriteType.Role,
      allow: text ? 0n : P.ViewChannel,
      deny: text
        ? textAccess
        : P.Connect | P.Speak | P.SendMessages | P.ReadMessageHistory,
    },
    ...[teamRoleId, organiserRoleId].map((id) => ({
      id,
      type: OverwriteType.Role,
      allow: access,
      deny: 0n,
    })),
    {
      id: botId,
      type: OverwriteType.Member,
      allow: access | management,
      deny: 0n,
    },
  ];
}

export interface GuildResources {
  guild: Guild;
  bot: GuildMember;
  roles: Map<string, Role>;
  channels: Map<string, GuildBasedChannel>;
  category: CategoryChannel | null;
  organiser: Role | null;
  gameRoomRoles: Map<string, Set<string>>;
  gameRoomChannelIds: Set<string>;
  gameRoomChannelClaims: Map<string, number>;
}

export async function loadGuildResources(
  guild: Guild,
  db = prismaClient
): Promise<GuildResources> {
  const [roles, channels, bot, games] = await Promise.all([
    guild.roles.fetch(),
    guild.channels.fetch(),
    guild.members.fetchMe({ force: true }),
    db.eventGame.findMany({
      where: {
        event: { guildId: guild.id },
        audit: { some: { action: roomAuditAction } },
      },
      select: { audit: true },
    }),
  ]);
  const config = ConfigManager.getConfig();
  const category = channels.get(config.channels.eventCategory || "");
  const gameRoomRoles = new Map<string, Set<string>>();
  const rooms = games.flatMap(gameRooms);
  const gameRoomChannelClaims = new Map<string, number>();
  for (const room of rooms)
    if (room.channelId)
      gameRoomChannelClaims.set(
        room.channelId,
        (gameRoomChannelClaims.get(room.channelId) ?? 0) + 1
      );
  for (const room of rooms) {
    if (!room.channelId || gameRoomChannelClaims.get(room.channelId) !== 1)
      continue;
    const channel = channels.get(room.channelId);
    if (
      channel &&
      !reservedResource(channel.id) &&
      channel.guild.id === guild.id &&
      channel.type === channelType(room.kind) &&
      channel.parentId === room.categoryId &&
      room.categoryId === category?.id &&
      room.organiserId === config.roles.organiserRole &&
      room.botId === bot.id &&
      sameOverwrites(channel, roomOverwrites(guild.id, room))
    )
      gameRoomRoles.set(channel.id, new Set(room.roleIds));
  }
  return {
    guild,
    bot,
    roles,
    channels: new Map<string, GuildBasedChannel>(
      [...channels].flatMap(([id, channel]) =>
        channel ? [[id, channel] as const] : []
      )
    ),
    category:
      category?.type === ChannelType.GuildCategory &&
      category.guild.id === guild.id
        ? category
        : null,
    organiser: roles.get(config.roles.organiserRole) || null,
    gameRoomRoles,
    gameRoomChannelIds: new Set(gameRoomChannelClaims.keys()),
    gameRoomChannelClaims,
  };
}

export function reservedResource(id: string) {
  const config = ConfigManager.getConfig();
  return (
    Object.values(config.roles).includes(id) ||
    Object.values(config.channels).includes(id)
  );
}

export function roleSafetyProblems(ctx: GuildResources, role: Role): string[] {
  const problems: string[] = [];
  if (role.guild.id !== ctx.guild.id)
    problems.push("Role belongs to another server.");
  if (role.id === ctx.guild.id || reservedResource(role.id))
    problems.push("Role is reserved for another purpose.");
  if (role.managed)
    problems.push("Role is managed by Discord or an integration.");
  if (role.permissions.bitfield !== 0n)
    problems.push(
      "Role has server-wide permissions enabled; team roles must have none."
    );
  if (ctx.bot.roles.highest.comparePositionTo(role) <= 0)
    problems.push("Role is at or above the bot's highest role.");
  if (!ctx.bot.permissions.has(P.ManageRoles))
    problems.push("Bot lacks Manage Roles.");
  return problems;
}

export function safeRole(ctx: GuildResources, role: Role) {
  return roleSafetyProblems(ctx, role).length === 0;
}

export function channelType(resource: "text" | "voice") {
  return resource === "text" ? ChannelType.GuildText : ChannelType.GuildVoice;
}

export function sameOverwrites(
  channel: GuildBasedChannel,
  desired: TeamOverwrite[]
) {
  if (!("permissionOverwrites" in channel)) return false;
  const actual = channel.permissionOverwrites.cache;
  return (
    actual.size === desired.length &&
    desired.every((row) => {
      const current = actual.get(row.id);
      return (
        current?.type === row.type &&
        current.allow.bitfield === row.allow &&
        current.deny.bitfield === row.deny
      );
    })
  );
}

export interface CreationRequest {
  guild: Guild;
  resource: TeamResource;
  name: string;
  reason: string;
  parentId?: string;
  overwrites?: TeamOverwrite[];
}
export type CreateTeamResource = (request: CreationRequest) => Promise<string>;

// Discord.js normally retries 5xx and selected transport errors. Creation is
// non-idempotent, so use a dedicated, rate-limited REST transport with retries
// disabled. Other bot requests keep their existing retry policy.
const creationRest = new WeakMap<Guild["client"], REST>();
export const createTeamResource: CreateTeamResource = async (request) => {
  const { guild, resource, name, reason, parentId, overwrites } = request;
  let rest = creationRest.get(guild.client);
  if (!rest) {
    if (!guild.client.token)
      throw new Error("Discord client is not authenticated.");
    rest = new REST({ retries: 0 }).setToken(guild.client.token);
    attachDiscordRateLimitLogging(rest);
    creationRest.set(guild.client, rest);
  }
  const result = (await rest.post(
    resource === "role"
      ? Routes.guildRoles(guild.id)
      : Routes.guildChannels(guild.id),
    {
      reason,
      body:
        resource === "role"
          ? { name, permissions: "0", mentionable: false, hoist: false }
          : {
              name,
              type: channelType(resource),
              parent_id: parentId,
              permission_overwrites: overwrites?.map((row) => ({
                id: row.id,
                type: row.type,
                allow: row.allow.toString(),
                deny: row.deny.toString(),
              })),
            },
    }
  )) as { id?: unknown };
  if (typeof result?.id !== "string" || !result.id)
    throw new Error("Discord creation returned no resource ID.");
  return result.id;
};

/** Exact audit reason, bot executor and resource type; never match names. */
export async function findOperationEvidence(
  ctx: GuildResources,
  teamId: string,
  intent: ResourceIntent
): Promise<string[]> {
  if (!ctx.bot.permissions.has(P.ViewAuditLog)) return [];
  const type =
    intent.resource === "role"
      ? AuditLogEvent.RoleCreate
      : AuditLogEvent.ChannelCreate;
  const logs = await ctx.guild.fetchAuditLogs({ type, limit: 100 });
  const reason = operationReason(teamId, intent);
  return [
    ...new Set(
      logs.entries
        .filter(
          (entry) =>
            entry.reason === reason &&
            entry.executorId === ctx.bot.id &&
            !!entry.targetId
        )
        .map((entry) => entry.targetId!)
    ),
  ];
}
