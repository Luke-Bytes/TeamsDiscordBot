import type { EventGame } from "@prisma/client";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";

export const GAME_NAMESPACE = "ux:eg:";

export function announcementManageRow(
  game: Pick<EventGame, "eventId" | "id" | "number">
) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(
        `${GAME_NAMESPACE}open:${game.eventId}:${game.number}:${game.id}`
      )
      .setLabel("Manage match")
      .setStyle(ButtonStyle.Secondary)
  );
}
