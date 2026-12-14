import type { EventGame } from "@prisma/client";
import { OverwriteType, PermissionFlagsBits as P } from "discord.js";

export const roomAuditAction = "SIDE_ROOM";
export type GameRoom = {
  key: string;
  token: string;
  kind: "text" | "voice";
  /** Missing on legacy rooms; preserve their exact ownership evidence. */
  voiceAccess?: "connect-only";
  name: string;
  categoryId: string;
  roleIds: string[];
  memberIds?: string[];
  organiserId: string;
  botId: string;
  channelId: string | null;
  rosterMessageId?: string | null;
  removed: boolean;
};

export function gameRooms(game: Pick<EventGame, "audit">): GameRoom[] {
  const rooms = new Map<string, GameRoom>();
  for (const entry of game.audit) {
    if (entry.action !== roomAuditAction) continue;
    const value = entry.next as unknown as GameRoom;
    if (
      !value ||
      !["text", "voice"].includes(value.kind) ||
      (value.voiceAccess !== undefined &&
        (value.kind !== "voice" || value.voiceAccess !== "connect-only")) ||
      ![
        value.key,
        value.token,
        value.name,
        value.categoryId,
        value.organiserId,
        value.botId,
      ].every((id) => typeof id === "string" && id.length > 0) ||
      !Array.isArray(value.roleIds) ||
      !value.roleIds.length ||
      value.roleIds.some((id) => typeof id !== "string" || !id) ||
      new Set(value.roleIds).size !== value.roleIds.length ||
      (value.memberIds !== undefined &&
        (!Array.isArray(value.memberIds) ||
          value.memberIds.some(
            (id) =>
              typeof id !== "string" ||
              !/^\d{17,20}$/.test(id) ||
              value.roleIds.includes(id) ||
              id === value.botId ||
              id === value.organiserId
          ) ||
          new Set(value.memberIds).size !== value.memberIds.length ||
          value.memberIds.length + value.roleIds.length + 3 > 100)) ||
      !(
        value.channelId === null ||
        (typeof value.channelId === "string" && value.channelId)
      ) ||
      !(
        value.rosterMessageId === undefined ||
        value.rosterMessageId === null ||
        (typeof value.rosterMessageId === "string" && value.rosterMessageId)
      ) ||
      typeof value.removed !== "boolean"
    )
      throw new Error("Invalid event game room checkpoint.");
    rooms.set(value.key, value);
  }
  return [...rooms.values()].filter((room) => !room.removed);
}

export function roomOverwrites(guildId: string, room: GameRoom) {
  const text = P.ViewChannel | P.ReadMessageHistory | P.SendMessages;
  const access =
    room.kind === "voice"
      ? room.voiceAccess === "connect-only"
        ? P.Connect
        : text | P.Connect | P.Speak
      : text;
  return [
    { id: guildId, type: OverwriteType.Role, allow: 0n, deny: access },
    ...[...room.roleIds, room.organiserId].map((id) => ({
      id,
      type: OverwriteType.Role,
      allow: access,
      deny: 0n,
    })),
    ...(room.memberIds ?? []).map((id) => ({
      id,
      type: OverwriteType.Member,
      allow: access,
      deny: 0n,
    })),
    {
      id: room.botId,
      type: OverwriteType.Member,
      allow: access | P.ManageChannels | P.ManageRoles,
      deny: 0n,
    },
  ];
}

export function roomReason(gameId: string, room: GameRoom) {
  return `event-game-room:${gameId}:${room.token}`;
}
