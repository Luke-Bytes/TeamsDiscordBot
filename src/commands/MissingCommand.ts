import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  MessageFlags,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import { checkMissingPlayersInVC } from "../util/Utils";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { eventMissing } from "../logic/EventGameAttendance";
import { eventRequestMessage } from "../logic/EventRequestError";
import { summaryEmbeds } from "../util/DiscordPresentation";

export default class MissingCommand implements Command {
  data = new SlashCommandBuilder()
    .setName("missing")
    .setDescription(
      "Check which players are missing from a team's voice channel."
    )
    .addStringOption((option) =>
      option
        .setName("team")
        .setDescription("The team to check (RED or BLUE)")
        .setRequired(false)
        .addChoices(
          { name: "RED", value: "RED" },
          { name: "BLUE", value: "BLUE" }
        )
    )
    .addIntegerOption((option) =>
      option.setName("game").setDescription("Event game number").setMinValue(1)
    );

  name = "missing";
  description = "Check missing players in team voice channels.";
  buttonIds = [];

  async execute(interaction: ChatInputCommandInteraction) {
    if (
      !PermissionsUtil.isChannel(interaction, "redTeamChat") &&
      !PermissionsUtil.isChannel(interaction, "blueTeamChat")
    ) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const pages = summaryEmbeds(
          "Event game attendance",
          await eventMissing(interaction)
        );
        await interaction.editReply({
          embeds: [pages[0]],
          allowedMentions: { parse: [] },
        });
        for (const embed of pages.slice(1))
          await interaction.followUp({
            embeds: [embed],
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
      } catch (error) {
        await interaction.editReply({
          content: eventRequestMessage(error),
          allowedMentions: { parse: [] },
        });
      }
      return;
    }

    const requestedTeam = interaction.options.getString("team");
    let team: "RED" | "BLUE";
    if (requestedTeam === "RED" || requestedTeam === "BLUE") {
      team = requestedTeam;
    } else if (PermissionsUtil.isChannel(interaction, "redTeamChat")) {
      team = "RED";
    } else {
      team = "BLUE";
    }

    await checkMissingPlayersInVC(interaction.guild!, team, async (msg) => {
      await interaction.reply({ content: msg });
    });
  }
}
