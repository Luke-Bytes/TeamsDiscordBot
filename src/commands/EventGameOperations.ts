import type { EventGame } from "@prisma/client";
import type { Guild } from "discord.js";
import { eventGameService, type ScheduleGame } from "../logic/EventGameService";
import { EventRequestError } from "../logic/EventRequestError";
import {
  publishEventGame,
  refreshEventGameMessages,
} from "../logic/EventGameDiscord";
import { syncEventGameRooms } from "../logic/EventGameRooms";
import { gameSummary } from "../logic/EventGameReports";
import {
  addRosterPlayers,
  assignRosterSide,
  swapRosterPlayer,
} from "../logic/EventGameRoster";
import { gameRooms } from "../logic/EventGameRoomState";

export async function scheduleAndPublishGame(
  guild: Guild,
  eventId: string,
  actor: string,
  input: ScheduleGame
) {
  const game = await eventGameService.schedule(guild.id, eventId, actor, input);
  try {
    return { game: await publishEventGame(guild, game), warning: undefined };
  } catch (error) {
    return {
      game,
      warning:
        error instanceof EventRequestError
          ? error.message
          : "Match saved, but publication could not be verified. Inspect the saved delivery checkpoints before retrying.",
    };
  }
}

export async function refreshGameReport(
  guild: Guild,
  game: EventGame,
  text = gameSummary(game)
) {
  const failures = await refreshEventGameMessages(guild, game);
  return (
    text +
    (failures.length
      ? "\n\n**Game saved, but not all announcements were updated.**\n" +
        failures.length +
        " announcement(s) could not be refreshed. Use /event-game recover."
      : "")
  );
}

export async function updateGameRooms(
  guild: Guild,
  game: EventGame,
  actor: string,
  clear = false
) {
  try {
    return await syncEventGameRooms(guild, game, actor, clear);
  } catch (error) {
    return {
      incomplete: true,
      message:
        "**Room setup or cleanup needs attention.**\n" +
        (error instanceof EventRequestError
          ? error.message
          : "Check the bot’s channel permissions and retry /event-game rooms."),
    };
  }
}

export async function gameRoomReport(
  guild: Guild,
  game: EventGame,
  actor: string,
  clear = false,
  details?: string
) {
  const { message } = await updateGameRooms(guild, game, actor, clear);
  const current = await eventGameService.get(
    guild.id,
    game.eventId,
    game.number
  );
  return refreshGameReport(
    guild,
    current,
    (details ?? gameSummary(current)) + "\n\n" + message
  );
}

export type RosterEdit =
  | { action: "add"; players: string[] }
  | { action: "swap"; outgoing: string; incoming: string }
  | { action: "pick"; player: string; side: string };

export async function editGameRoster(
  guild: Guild,
  game: EventGame,
  actor: string,
  edit: RosterEdit
) {
  const updated =
    edit.action === "add"
      ? await addRosterPlayers(guild, game, actor, edit.players)
      : edit.action === "swap"
        ? await swapRosterPlayer(
            guild,
            game,
            actor,
            edit.outgoing,
            edit.incoming
          )
        : await assignRosterSide(guild, game, actor, edit.player, edit.side);
  const saved =
    edit.action === "add"
      ? `Game #${game.number}: ${edit.players.length} player(s) added to the locked roster.`
      : edit.action === "swap"
        ? `Game #${game.number}: roster substitution saved.`
        : `Game #${game.number}: guest assignment saved.`;
  return gameRooms(updated).length && edit.action !== "pick"
    ? gameRoomReport(guild, updated, actor, false, saved)
    : refreshGameReport(guild, updated, saved);
}
