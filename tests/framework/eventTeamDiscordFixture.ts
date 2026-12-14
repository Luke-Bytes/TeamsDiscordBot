import {
  ChannelType,
  Collection,
  PermissionFlagsBits as P,
  PermissionsBitField,
} from "discord.js";
import { ConfigManager } from "../../src/ConfigManager";
import type {
  CreationRequest,
  TeamOverwrite,
} from "../../src/logic/EventTeamDiscordResources";

/** Offline Discord boundary shared by unit and isolated MongoDB tests. */
export function createEventDiscordFixture(guildId = "team-guild") {
  const config = ConfigManager.getConfig();
  const old = {
    category: config.channels.eventCategory,
    organiser: config.roles.organiserRole,
    participant: config.roles.eventParticipantRole,
  };
  config.channels.eventCategory = `${guildId}-category`;
  config.roles.organiserRole = `${guildId}-organiser`;
  config.roles.eventParticipantRole = undefined;
  const roleMap = new Collection<string, any>();
  const channelMap = new Collection<string, any>();
  const memberMap = new Collection<string, any>();
  const requests: CreationRequest[] = [];
  const audit: any[] = [];
  const operations: string[] = [];
  let serial = 0;
  const permissions = new PermissionsBitField(
    Object.values(P).reduce((bits, bit) => bits | bit, 0n)
  );
  const f: any = {
    guildId,
    roleMap,
    channelMap,
    memberMap,
    requests,
    audit,
    operations,
    beforeCreate: undefined,
    afterCreate: undefined,
    onRoleChange: undefined,
    failDelete: new Set<string>(),
    missingMembers: new Set<string>(),
    permissions,
    restore: () => {
      config.channels.eventCategory = old.category;
      config.roles.organiserRole = old.organiser;
      config.roles.eventParticipantRole = old.participant;
    },
  };
  const bot = {
    id: "bot",
    permissions,
    roles: {
      highest: { comparePositionTo: (role: any) => 100 - role.position },
    },
  };
  const guild: any = {
    id: guildId,
    roles: {
      fetch: async (id?: string) =>
        id ? (roleMap.get(id) ?? null) : new Collection(roleMap),
    },
    channels: {
      fetch: async (id?: string) =>
        id ? (channelMap.get(id) ?? null) : new Collection(channelMap),
    },
    members: {
      cache: memberMap,
      fetchMe: async () => bot,
      fetch: async ({ user }: any) => {
        if (Array.isArray(user))
          return new Collection(
            user
              .filter((id) => memberMap.has(id) && !f.missingMembers.has(id))
              .map((id) => [id, memberMap.get(id)])
          );
        if (f.missingMembers.has(user) || !memberMap.has(user))
          throw { code: 10007 };
        return memberMap.get(user);
      },
    },
    fetchAuditLogs: async ({ type }: any) => ({
      entries: new Collection(
        audit
          .filter((entry) => entry.action === type)
          .map((entry, i) => [String(i), entry])
      ),
    }),
  };
  f.guild = guild;
  f.bot = bot;
  f.client = {
    guilds: {
      cache: new Collection([[guildId, guild]]),
      fetch: async () => guild,
    },
  };
  f.addRole = (id: string, name = id) => {
    const role: any = {
      id,
      name,
      guild,
      managed: false,
      position: 1,
      color: 0,
      permissions: new PermissionsBitField(0n),
      get members() {
        return memberMap.filter((member) => member.roles.cache.has(id));
      },
      setName: async (newName: string) => {
        role.name = newName;
        operations.push(`rename:${id}`);
        return role;
      },
      delete: async () => {
        operations.push(`delete:${id}`);
        if (f.failDelete.has(id)) throw new Error("delete failed");
        roleMap.delete(id);
        for (const member of memberMap.values()) member.roles.cache.delete(id);
        return role;
      },
    };
    roleMap.set(id, role);
    return role;
  };
  f.addChannel = (
    id: string,
    type: ChannelType,
    parentId: string | null,
    name = id,
    overwrites: TeamOverwrite[] = []
  ) => {
    const convert = (rows: TeamOverwrite[]) =>
      new Collection(
        rows.map((row) => [
          row.id,
          {
            ...row,
            allow: new PermissionsBitField(row.allow),
            deny: new PermissionsBitField(row.deny),
          },
        ])
      );
    const channel: any = {
      id,
      type,
      parentId,
      guild,
      name,
      topic: "custom topic",
      members: new Collection<string, unknown>(),
      permissionOverwrites: { cache: convert(overwrites) },
      permissionsFor: () => permissions,
      edit: async (options: any) => {
        operations.push(`edit:${id}`);
        if (options.name) channel.name = options.name;
        if (options.parent) channel.parentId = options.parent;
        if (options.permissionOverwrites)
          channel.permissionOverwrites.cache = convert(
            options.permissionOverwrites
          );
        return channel;
      },
      delete: async () => {
        operations.push(`delete:${id}`);
        if (f.failDelete.has(id)) throw new Error("delete failed");
        channelMap.delete(id);
        return channel;
      },
    };
    channelMap.set(id, channel);
    return channel;
  };
  f.addMember = (id: string, roleIds: string[] = []) => {
    const cache = new Collection<string, any>(
      roleIds.map((roleId) => [roleId, roleMap.get(roleId) ?? { id: roleId }])
    );
    const member = {
      id,
      partial: false,
      roles: {
        cache,
        add: async (roleId: string) => {
          operations.push(`add:${id}:${roleId}`);
          await f.onRoleChange?.(id, roleId, "add");
          cache.set(roleId, roleMap.get(roleId));
        },
        remove: async (roleId: string) => {
          operations.push(`remove:${id}:${roleId}`);
          await f.onRoleChange?.(id, roleId, "remove");
          cache.delete(roleId);
        },
      },
    };
    memberMap.set(id, member);
    return member;
  };
  f.addRole(guildId, "@everyone");
  f.addRole(config.roles.organiserRole);
  f.addRole("unrelated");
  f.category = f.addChannel(
    config.channels.eventCategory,
    ChannelType.GuildCategory,
    null
  );
  f.create = async (request: CreationRequest) => {
    requests.push(request);
    await f.beforeCreate?.(request);
    const id = `owned-${guildId}-${++serial}`;
    if (request.resource === "role") f.addRole(id, request.name);
    else
      f.addChannel(
        id,
        request.resource === "text"
          ? ChannelType.GuildText
          : ChannelType.GuildVoice,
        request.parentId!,
        request.name,
        request.overwrites
      );
    audit.push({
      reason: request.reason,
      executorId: bot.id,
      targetId: id,
      action: request.resource === "role" ? 30 : 10,
    });
    await f.afterCreate?.(request, id);
    return id;
  };
  return f;
}
