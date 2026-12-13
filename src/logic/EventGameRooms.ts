import { randomUUID } from "crypto";
import { AuditLogEvent, type Guild } from "discord.js";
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
  sameOverwrites,
  type CreateTeamResource,
} from "./EventTeamDiscordResources";
import type { EventDatabase } from "./EventTransaction";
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

type RoomService = Pick<EventGameService, "get" | "mutate">;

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
        existing?.channelId !== expected?.channelId
      )
        throw new EventRequestError(
          "Game rooms changed. Retry the room operation."
        );
      if (
        !expected &&
        (!activeGameStatuses.includes(current.status) ||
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
    return await guild.channels.fetch(room.channelId!, { force: true });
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
  dependencies: {
    service: RoomService;
    db: EventDatabase;
    create: CreateTeamResource;
  } = {
    service: eventGameService,
    db: prismaClient,
    create: createTeamResource,
  }
): Promise<string> {
  const { service, db, create } = dependencies;
  let game = await service.get(guild.id, initial.eventId, initial.number);
  const remove = clear || !activeGameStatuses.includes(game.status);
  if (remove && !gameRooms(game).length)
    return "No temporary game rooms remain.";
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
  for (const room of gameRooms(game)) {
    const channel = await fetchRoom(guild, room);
    if (
      channel &&
      (owned.has(channel.id) ||
        reservedResource(channel.id) ||
        channel.guild.id !== guild.id ||
        channel.type !== channelType(room.kind) ||
        channel.parentId !== room.categoryId)
    )
      throw new EventRequestError(
        "A saved game room has unexpected ownership or location. Check it before retrying."
      );
    if (channel && remove) {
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
  if (remove) return "Temporary game rooms cleared.";
  if (game.sides.length < 2)
    return "Select playing sides before creating game rooms.";
  if (
    !ctx.category ||
    !ctx.bot.permissions.has(requiredPermissions) ||
    !ctx.category.permissionsFor(ctx.bot)?.has(requiredPermissions) ||
    !validOrganiser(ctx, owned)
  )
    throw new EventRequestError(
      "The event category, organiser role or bot channel permissions are not configured correctly."
    );

  const desired: GameRoom[] = [];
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
    for (const kind of ["voice", "text"] as const) {
      const colour = (side.colour ?? side.id).toLowerCase();
      desired.push({
        key: side.id + ":" + kind,
        kind,
        token: randomUUID(),
        name: `game-${game.number}-${colour}`,
        categoryId: ctx.category.id,
        roleIds,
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
  }
  return game.sides
    .map((side) => {
      const rooms = gameRooms(game).filter((r) =>
        r.key.startsWith(side.id + ":")
      );
      return `**${side.colour ?? side.label}** — ${rooms.map((r) => `<#${r.channelId}>`).join(" · ")}`;
    })
    .join("\n");
}
