import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  type InteractionEditReplyOptions,
} from "discord.js";
import type { GameInstance } from "../database/GameInstance";
import { OwnedInteractionSessions } from "../util/OwnedInteractionSessions";
import { parseInteractionId } from "../util/InteractionRoutes";

export const GAME_RESULT_NAMESPACE = "ux:fwresult:" as const;
export const GAME_END_ROUTE = GAME_RESULT_NAMESPACE + "end:";
export const GAME_FINALISE_ROUTE = GAME_RESULT_NAMESPACE + "finalise:";
export const GAME_FINALISE_CONFIRM_ROUTE = GAME_RESULT_NAMESPACE + "confirm:";

const confirmations = new OwnedInteractionSessions<{
  lifecycle: string;
  winner: GameInstance["gameWinner"];
}>();

export function gameResultRow(game: GameInstance) {
  if (game.isRestarting || game.endWorkflowStatus !== "idle") return;
  const token = game.getLifecycleToken();
  if (
    !game.isFinished &&
    game.getGameStartStatus() === "started" &&
    game.hasFinalizedPlayableTeams()
  ) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(GAME_END_ROUTE + token)
        .setLabel("End Game")
        .setStyle(ButtonStyle.Secondary)
    );
  }
  if (
    game.isFinished &&
    game.gameWinner &&
    !game.scenarios.runtimeShutdownBlock()
  ) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(GAME_FINALISE_ROUTE + token)
        .setLabel("Review Finalisation")
        .setStyle(ButtonStyle.Secondary)
    );
  }
}

function owner(interaction: ButtonInteraction) {
  return {
    userId: interaction.user.id,
    guildId: interaction.guildId ?? "",
    channelId: interaction.channelId,
  };
}

export function finalisationPrompt(
  interaction: ButtonInteraction,
  game: GameInstance
): InteractionEditReplyOptions {
  const token = confirmations.create(owner(interaction), {
    lifecycle: game.getLifecycleToken(),
    winner: game.gameWinner,
  });
  return {
    content:
      "Finalising saves the result, closes MVP voting and cleans up this match. Check the winner and allow players time to vote before confirming.",
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(GAME_FINALISE_CONFIRM_ROUTE + token)
          .setLabel("Confirm Save & Cleanup")
          .setStyle(ButtonStyle.Danger)
      ),
    ],
    allowedMentions: { parse: [] },
  };
}

export function consumeFinalisation(interaction: ButtonInteraction) {
  const parsed = parseInteractionId(
    interaction.customId,
    GAME_RESULT_NAMESPACE
  );
  if (parsed?.action !== "confirm") return;
  return confirmations.consume(parsed.token, owner(interaction));
}
