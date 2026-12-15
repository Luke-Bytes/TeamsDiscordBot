import { randomUUID } from "crypto";
import {
  AuditLogEvent,
  ChannelType,
  PermissionFlagsBits as P,
  type Guild,
} from "discord.js";
import type { EventGame } from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import { discordErrorCode } from "../util/DiscordFailures";
import { EventRequestError } from "./EventRequestError";
import {
  audit,
  activeGameStatuses,
  eventGameService,
  type EventGameService,
} from "./EventGameService";
import {
  channelType,
  createTeamResource,
  definitiveCreateFailure,
  loadGuildResources,
  parseCheckpoint,
  requiredPermissions,
  reservedResource,
  resourceName,
  sameOverwrites,
  type CreateTeamResource,
} from "./EventTeamDiscordResources";
import type { EventDatabase } from "./EventTransaction";
import {
  guestRoster,
  rosterLocked,
  sameRosterIdentity,
} from "./EventGameRosterState";
import { currentRosterEligibility } from "./EventGameRoster";
import { syncRoomRoster } from "./EventGameRoomRoster";
import {
  ownedIds,
  validOrganiser,
  validRole,
} from "./EventTeamDiscordPreflight";
import {
  gameRooms,
  roomAuditAction,
  roomOverwrites,
  roomReason,
  type GameRoom,
} from "./EventGameRoomState";

import {
  claimEventVoiceMove,
  requireEventVoiceClaim,
} from "./EventVoiceMoveClaim";

type RoomService = Pick<EventGameService, "get" | "mutate">;
type RoomDependencies = {
  service: RoomService;
  db: EventDatabase;
  create: CreateTeamResource;
};
const roomDependencies: RoomDependencies = {
  service: eventGameService,
  db: prismaClient,
  create: createTeamResource,
};

async function checkpoint(
  service: RoomService,
  guild: Guild,
  game: EventGame,
  actor: string,
  room: GameRoom,
  expected: GameRoom | undefined
) {
  return service.mutate(
    guild.id,
    game.eventId,
    game.number,
    async (tx, current) => {
      const existing = gameRooms(current).find((r) => r.key === room.key);
      if (
        existing?.token !== expected?.token ||
        existing?.channelId !== expected?.channelId ||
        existing?.rosterMessageId !== expected?.rosterMessageId
      )
        throw new EventRequestError(
          "Game rooms changed. Retry the room operation."
        );
      if (
        room.rosterMessageId === null &&
        expected?.rosterMessageId === undefined &&
        (current.revision !== game.revision ||
          current.status !== "SCHEDULED" ||
          !rosterLocked(current))
      )
        throw new EventRequestError(
          "Game changed. Retry the roster notification."
        );
      if (
        !expected &&
        (current.revision !== game.revision ||
          !activeGameStatuses.includes(current.status) ||
          JSON.stringify(current.sides) !== JSON.stringify(game.sides))
      )
        throw new EventRequestError(
          "Game or sides changed. Retry the room operation."
        );
      return tx.eventGame.update({
        where: { id: current.id },
        data: {
          audit: { push: audit(roomAuditAction, actor, null, expected, room) },
          revision: { increment: 1 },
        },
      });
    }
  );
}

async function recoverRoom(
  service: RoomService,
  guild: Guild,
  game: EventGame,
  actor: string,
  room: GameRoom
) {
  const logs = await guild.fetchAuditLogs({
    type: AuditLogEvent.ChannelCreate,
    limit: 100,
  });
  const ids = [
    ...new Set(
      logs.entries
        .filter(
          (entry) =>
            entry.reason === roomReason(game.id, room) &&
            entry.executorId === room.botId &&
            entry.targetId
        )
        .map((entry) => entry.targetId!)
    ),
  ];
  if (ids.length !== 1)
    throw new EventRequestError(
      "A room creation is uncertain. Check the Discord audit log before retrying; no duplicate channel was created by this retry."
    );
  const updated = { ...room, channelId: ids[0] };
  return checkpoint(service, guild, game, actor, updated, room);
}

async function fetchRoom(guild: Guild, room: GameRoom) {
  try {
    const channel = await guild.channels.fetch(room.channelId!, {
      force: true,
    });
    if (!channel)
      throw new EventRequestError(
        "A saved game room could not be verified. Its ownership was retained; retry the room operation."
      );
    return channel;
  } catch (error) {
    if (discordErrorCode(error) === 10003) return null;
    throw error;
  }
}

export async function syncEventGameRooms(
  guild: Guild,
  initial: EventGame,
  actor: string,
  clear = false,
  dependencies: RoomDependencies = roomDependencies,
  existingClaim?: () => void
): Promise<{ message: string; incomplete: boolean }> {
  const release =
    existingClaim ?? claimEventVoiceMove(guild.id, initial.eventId);
  try {
    requireEventVoiceClaim(guild.id, release);
    return await reconcileGameRooms(guild, initial, actor, clear, dependencies);
  } finally {
    if (!existingClaim) release();
  }
}

async function assertGuestEligibility(db: EventDatabase, game: EventGame) {
  const guests = guestRoster(game);
  if (!guests.length) return;
  const rows = await currentRosterEligibility(db, game);
  if (
    guests.some(
      (p) =>
        !rows.some((row) => row.eligible.some((e) => sameRosterIdentity(p, e)))
    )
  )
    throw new EventRequestError(
      "A picked guest is no longer eligible. Review the roster before creating rooms."
    );
}

async function assertRoomCreationPermissions(guild: Guild, room: GameRoom) {
  const [bot, category] = await Promise.all([
    guild.members.fetchMe({ force: true }).catch(() => null),
    guild.channels.fetch(room.categoryId, { force: true }).catch(() => null),
  ]);
  if (
    !bot ||
    bot.id !== room.botId ||
    !category ||
    category.type !== ChannelType.GuildCategory ||
    category.id !== room.categoryId ||
    category.guild.id !== guild.id ||
    !bot.permissions.has(requiredPermissions) ||
    !category.permissionsFor(bot)?.has(requiredPermissions)
  )
    throw new EventRequestError(
      "Bot channel permissions could not be verified. Previously created rooms remain saved. Check permissions before retrying."
    );
}

async function reconcileGameRooms(
  guild: Guild,
  initial: EventGame,
  actor: string,
  clear: boolean,
  dependencies: RoomDependencies
): Promise<{ message: string; incomplete: boolean }> {
  const { service, db, create } = dependencies;
  let game = await service.get(guild.id, initial.eventId, initial.number);
  if (game.id !== initial.id || game.revision !== initial.revision)
    throw new EventRequestError(
      "The match changed before room preparation. Refresh and retry."
    );
  const remove = clear || !activeGameStatuses.includes(game.status);
  if (remove && !gameRooms(game).length)
    return { message: "No temporary game rooms remain.", incomplete: false };
  // Recover only from exact audit-log evidence, never a channel name.
  for (const room of gameRooms(game)) {
    if (!room.channelId)
      game = await recoverRoom(service, guild, game, actor, room);
  }
  const [ctx, teams] = await Promise.all([
    loadGuildResources(guild, db),
    db.eventTeam.findMany({
      where: { event: { guildId: guild.id } },
      include: {
        event: {
          select: {
            id: true,
            guildId: true,
            state: true,
            teamsConfirmedAt: true,
            draft: { select: { status: true } },
          },
        },
      },
    }),
  ]);
  const owned = ownedIds(teams);
  if (
    gameRooms(game).some(
      (room) =>
        room.channelId && ctx.gameRoomChannelClaims.get(room.channelId) !== 1
    )
  )
    throw new EventRequestError(
      "Saved game room ownership is ambiguous. Check the match checkpoints before retrying; no rooms were deleted."
    );
  if (remove) {
    for (const room of gameRooms(game).filter((r) => r.kind === "voice")) {
      const channel = await fetchRoom(guild, room);
      if (channel?.type === ChannelType.GuildVoice && channel.members.size)
        throw new EventRequestError(
          "A side VC is occupied. Use /event-game move back before clearing rooms."
        );
    }
  }
  for (const room of gameRooms(game)) {
    const channel = await fetchRoom(guild, room);
    if (
      channel &&
      (channel.id !== room.channelId ||
        owned.has(channel.id) ||
        reservedResource(channel.id) ||
        channel.guild.id !== guild.id ||
        channel.type !== channelType(room.kind) ||
        channel.parentId !== room.categoryId)
    )
      throw new EventRequestError(
        "A saved game room has unexpected ownership or location. Check it before retrying."
      );
    if (channel && remove) {
      const current = await service.get(guild.id, game.eventId, game.number);
      if (current.id !== game.id || current.revision !== game.revision)
        throw new EventRequestError(
          "The game changed during room cleanup. Review the remaining rooms and retry."
        );
      if (channel.type === ChannelType.GuildVoice && channel.members.size)
        throw new EventRequestError(
          "A side VC is occupied. Return players before clearing rooms."
        );
      try {
        await channel.delete(roomReason(game.id, room));
      } catch (error) {
        if (discordErrorCode(error) !== 10003) throw error;
      }
    }
    if (!channel || remove)
      game = await checkpoint(
        service,
        guild,
        game,
        actor,
        { ...room, removed: true },
        room
      );
    else if (!sameOverwrites(channel, roomOverwrites(guild.id, room)))
      throw new EventRequestError(
        "A game room's permissions have changed. Clear the game rooms before recreating them."
      );
  }
  if (remove)
    return { message: "Temporary game rooms cleared.", incomplete: false };
  if (game.sides.length < 2)
    return {
      message: "Select playing sides before creating game rooms.",
      incomplete: false,
    };
  if (
    !ctx.category ||
    !ctx.bot.permissions.has(requiredPermissions) ||
    !ctx.category.permissionsFor(ctx.bot)?.has(requiredPermissions) ||
    !validOrganiser(ctx, owned)
  )
    throw new EventRequestError(
      "The event category, organiser role or bot channel permissions are not configured correctly."
    );

  const guests = guestRoster(game);
  await assertGuestEligibility(db, game);
  const desired: GameRoom[] = [];
  const existingRooms = gameRooms(game);
  const occupiedNames = new Set(
    [...ctx.channels.values()]
      .filter(
        (channel) =>
          "parentId" in channel &&
          channel.parentId === ctx.category!.id &&
          !existingRooms.some((room) => room.channelId === channel.id)
      )
      .map((channel) => channel.name.toLowerCase())
  );
  for (const side of game.sides) {
    const roleIds = side.teams.map((snapshot) => {
      const team = teams.find(
        (t) =>
          t.id === snapshot.teamId && t.eventId === game.eventId && !t.deletedAt
      );
      const role = team?.discordRoleId && ctx.roles.get(team.discordRoleId);
      const delivery = game.deliveries.find(
        (d) => d.teamId === snapshot.teamId
      );
      if (
        !team ||
        !role ||
        delivery?.roleId !== role.id ||
        parseCheckpoint(team.resourceOperation).pending ||
        !validRole(ctx, team, role, owned, teams)
      )
        throw new EventRequestError(
          "A selected team's role is missing or unsafe. Sync event teams before creating rooms."
        );
      return role.id;
    });
    const memberIds = guests
      .filter((p) => p.sideId === side.id)
      .map((p) => p.discordUserId)
      .sort();
    if (
      memberIds.length + roleIds.length + 3 > 100 ||
      memberIds.some(
        (id) =>
          !/^\d{17,20}$/.test(id) ||
          id === guild.id ||
          id === ctx.bot.id ||
          id === ctx.organiser!.id ||
          roleIds.includes(id)
      )
    )
      throw new EventRequestError(
        "This side has too many individual grants or an invalid guest identity."
      );
    const base = resourceName(
      "text",
      side.teams.map((team) => team.name).join("-")
    );
    const savedName = existingRooms.find((room) =>
      room.key.startsWith(side.id + ":")
    )?.name;
    let name = savedName ?? base;
    if (!savedName && occupiedNames.has(name)) {
      const suffix = `-game-${game.number}-${(side.colour ?? side.id).toLowerCase()}`;
      name = base.slice(0, 100 - suffix.length) + suffix;
      for (let i = 2; occupiedNames.has(name); i++) {
        const extra = suffix + "-" + i;
        name = base.slice(0, 100 - extra.length) + extra;
      }
    }
    occupiedNames.add(name);
    for (const kind of ["voice", "text"] as const) {
      desired.push({
        key: side.id + ":" + kind,
        kind,
        ...(kind === "voice" ? { voiceAccess: "connect-only" as const } : {}),
        token: randomUUID(),
        name,
        categoryId: ctx.category.id,
        roleIds,
        ...(memberIds.length ? { memberIds } : {}),
        organiserId: ctx.organiser!.id,
        botId: ctx.bot.id,
        channelId: null,
        removed: false,
      });
    }
  }
  for (const room of desired) {
    const existing = gameRooms(game).find((r) => r.key === room.key);
    if (existing) {
      if (
        JSON.stringify(existing.roleIds) !== JSON.stringify(room.roleIds) ||
        JSON.stringify(existing.memberIds ?? []) !==
          JSON.stringify(room.memberIds ?? []) ||
        existing.categoryId !== room.categoryId ||
        existing.organiserId !== room.organiserId ||
        existing.botId !== room.botId
      )
        throw new EventRequestError(
          "Game room access has changed. Clear the rooms before recreating them."
        );
      continue;
    }
    game = await checkpoint(service, guild, game, actor, room, undefined);
    // Each acknowledged channel creation can take time. Recheck the current
    // permissions and guest identity before submitting another grant. If this
    // preflight fails, the intent is known not to have reached Discord.
    try {
      await assertRoomCreationPermissions(guild, room);
      await assertGuestEligibility(db, game);
    } catch (error) {
      await checkpoint(
        service,
        guild,
        game,
        actor,
        { ...room, removed: true },
        room
      );
      throw error;
    }
    let channelId: string;
    try {
      channelId = await create({
        guild,
        resource: room.kind,
        name: room.name,
        reason: roomReason(game.id, room),
        parentId: room.categoryId,
        overwrites: roomOverwrites(guild.id, room),
      });
    } catch (error) {
      if (definitiveCreateFailure(error))
        await checkpoint(
          service,
          guild,
          game,
          actor,
          { ...room, removed: true },
          room
        );
      throw new EventRequestError(
        "Could not create all game rooms. Retry the room command; uncertain creations are checked against the audit log first."
      );
    }
    game = await checkpoint(
      service,
      guild,
      game,
      actor,
      { ...room, channelId },
      room
    );
    if (!activeGameStatuses.includes(game.status))
      throw new EventRequestError(
        "The game ended during room creation. Ownership was saved; retry room cleanup."
      );
  }
  const rosterFailures: string[] = [];
  let rosterSynced = 0;
  if (game.status === "SCHEDULED" && rosterLocked(game)) {
    for (const desiredRoom of desired.filter((r) => r.kind === "text")) {
      try {
        game = await service.get(guild.id, game.eventId, game.number);
        if (game.status !== "SCHEDULED" || !rosterLocked(game)) break;
        const room = gameRooms(game).find((r) => r.key === desiredRoom.key);
        if (
          !room?.channelId ||
          JSON.stringify(room.roleIds) !==
            JSON.stringify(desiredRoom.roleIds) ||
          JSON.stringify(room.memberIds ?? []) !==
            JSON.stringify(desiredRoom.memberIds ?? []) ||
          room.categoryId !== desiredRoom.categoryId ||
          room.organiserId !== desiredRoom.organiserId ||
          room.botId !== desiredRoom.botId
        )
          throw new EventRequestError(
            "Side rooms changed. Retry the room command."
          );
        const channel = await fetchRoom(guild, room);
        if (
          !channel ||
          channel.type !== ChannelType.GuildText ||
          channel.guild.id !== guild.id ||
          channel.parentId !== room.categoryId ||
          owned.has(channel.id) ||
          reservedResource(channel.id) ||
          !sameOverwrites(channel, roomOverwrites(guild.id, room))
        )
          throw new EventRequestError(
            "The side roster channel is missing or unsafe."
          );
        if (
          room.rosterMessageId === undefined &&
          !channel.permissionsFor(ctx.bot)?.has(P.MentionEveryone) &&
          room.roleIds.some((id) => !ctx.roles.get(id)?.mentionable)
        )
          throw new EventRequestError(
            "The bot cannot mention the side's team roles."
          );
        game = await syncRoomRoster(
          channel,
          game,
          room,
          (next, expected) =>
            checkpoint(service, guild, game, actor, next, expected),
          () => service.get(guild.id, game.eventId, game.number),
          db
        );
        rosterSynced++;
      } catch (error) {
        rosterFailures.push(
          error instanceof EventRequestError
            ? error.message
            : "A side roster message could not be updated. Retry /event-game rooms."
        );
      }
    }
  }
  game = await service.get(guild.id, game.eventId, game.number);
  const links = game.sides
    .map((side) => {
      const rooms = gameRooms(game).filter((r) =>
        r.key.startsWith(side.id + ":")
      );
      return `**${side.colour ?? side.label}** — ${rooms.map((r) => `<#${r.channelId}>`).join(" · ")}`;
    })
    .join("\n");
  return {
    message: [
      links,
      rosterSynced ? `Locked roster messages synced: ${rosterSynced}.` : "",
      rosterFailures.length
        ? "**Some locked roster messages need attention.**\n" +
          [...new Set(rosterFailures)].join("\n")
        : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
    incomplete: rosterFailures.length > 0,
  };
}
