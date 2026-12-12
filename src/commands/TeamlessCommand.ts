import { Command } from "./CommandInterface.js";
import { SlashCommandBuilder, ChatInputCommandInteraction } from "discord.js";
import { GameInstance } from "../database/GameInstance";
import { escapeIgn } from "../util/Utils";
import { summaryEmbeds } from "../util/DiscordPresentation";

export default class TeamlessCommand implements Command {
  data = new SlashCommandBuilder()
    .setName("teamless")
    .setDescription("Displays all the registered players not on a team");

  name = "teamless";
  description = "Displays all the registered players not on a team";
  buttonIds = [];

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const gameInstance = GameInstance.getInstance();
    const undecidedPlayers = gameInstance.getPlayersOfTeam("UNDECIDED");

    const pages = summaryEmbeds(
      `Registered players without a team (${undecidedPlayers.length})`,
      undecidedPlayers.length
        ? undecidedPlayers
            .map((player) => escapeIgn(player.ignUsed ?? "Unknown player"))
            .join("\n")
        : "All registered players have a team, or no players have registered."
    );

    await interaction.reply({
      embeds: [pages[0]],
      allowedMentions: { parse: [] },
    });
    for (const embed of pages.slice(1))
      await interaction.followUp({
        embeds: [embed],
        allowedMentions: { parse: [] },
      });
  }
}
