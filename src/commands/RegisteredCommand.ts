import {
  ChatInputCommandInteraction,
  ButtonInteraction,
  SlashCommandBuilder,
  MessageFlags,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import { CurrentGameManager } from "../logic/CurrentGameManager";
import { PlayerInstance } from "../database/PlayerInstance";
import { registeredPlayersEmbed } from "../logic/gameFeed/RegisteredGameFeed";
import {
  NORMAL_GAME_PANEL_ROUTE,
  NORMAL_GAME_SCENARIO_ROUTE,
  normalGamePanelRow,
} from "../logic/gameFeed/NormalGameFeedControls";
import { openNormalGamePanel } from "./NormalGamePanel";

export default class RegisteredCommand implements Command {
  name = "registered";
  description = "Displays currently registered players";
  interactionNamespace = "ux:fw:" as const;
  buttonIds = [NORMAL_GAME_PANEL_ROUTE, NORMAL_GAME_SCENARIO_ROUTE];

  async handleButtonPress(interaction: ButtonInteraction): Promise<void> {
    await openNormalGamePanel(interaction);
  }
  data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description);

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const game = CurrentGameManager.getCurrentGame();
    const teams: ("UNDECIDED" | "RED" | "BLUE")[] = [
      "UNDECIDED",
      "RED",
      "BLUE",
    ];
    const allPlayers: PlayerInstance[] = teams
      .map((team) => game.getPlayersOfTeam(team))
      .flat();

    if (allPlayers.length === 0 && !game.announced) {
      await interaction.reply({
        content: "No players are currently registered.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.reply({
      embeds: [registeredPlayersEmbed()],
      components:
        game.announced && !game.isRestarting ? [normalGamePanelRow(game)] : [],
      allowedMentions: { parse: [] },
    });
  }
}
