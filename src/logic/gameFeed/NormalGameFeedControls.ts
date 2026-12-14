import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  TextChannel,
} from "discord.js";
import type { GameInstance } from "../../database/GameInstance";
import { Channels } from "../../Channels";
import { openScenarioButton } from "../scenarios/ScenarioPromptDelivery";

export const NORMAL_GAME_PANEL_ROUTE = "ux:fw:manage:";
export const NORMAL_GAME_SCENARIO_ROUTE = "ux:fw:scenario:";

export function normalGamePanelRow(game: GameInstance) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(NORMAL_GAME_PANEL_ROUTE + game.getLifecycleToken())
      .setLabel("Game Status & Actions")
      .setStyle(ButtonStyle.Secondary)
  );
}

/** Public entry points contain no private roster or scenario data. */
export function normalGameFeedControls(
  game: GameInstance,
  channel: TextChannel,
  registration: boolean
) {
  if (!game.announced || game.isRestarting) return [];
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  const row = normalGamePanelRow(game);
  const registrationChannel = Channels.registration;
  if (
    registration &&
    !game.isFinished &&
    registrationChannel &&
    registrationChannel.guild?.id === channel.guild?.id &&
    channel.guild?.id &&
    registrationChannel.id !== channel.id
  )
    row.addComponents(
      new ButtonBuilder()
        .setURL(registrationChannel.url)
        .setLabel("Go to Registration")
        .setStyle(ButtonStyle.Link)
    );
  rows.push(row);
  if (game.scenarios.definition) rows.push(openScenarioButton(game));
  return rows.map((entry) => entry.toJSON());
}
