import {
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  MessageFlags,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import { CurrentGameManager } from "../logic/CurrentGameManager";
import { PlayerInstance } from "../database/PlayerInstance";
import { registeredPlayersEmbed } from "../logic/gameFeed/RegisteredGameFeed";

export default class RegisteredCommand implements Command {
  name = "registered";
  description = "Displays currently registered players";
  buttonIds = [];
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

    if (allPlayers.length === 0) {
      await interaction.reply({
        content: "No players are currently registered.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.reply({
      embeds: [registeredPlayersEmbed()],
      allowedMentions: { parse: [] },
    });
  }
}
