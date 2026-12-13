import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  MessageFlags,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import { checkMissingPlayersInVC } from "../util/Utils";
import { PermissionsUtil } from "../util/PermissionsUtil";
import {
  eventMissing,
  manualAttendanceMessages,
} from "../logic/EventGameAttendance";
import { eventRequestMessage } from "../logic/EventRequestError";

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
        const { game, attendance, warnings } = await eventMissing(interaction);
        // Resolve the private deferred response first; subsequent follow-ups
        // can be public in the verified team channel.
        await interaction.editReply({
          content: ["Attendance checked.", ...warnings]
            .join("\n")
            .slice(0, 2000),
          allowedMentions: { parse: [] },
        });
        let failed = 0;
        const guild = interaction.guild!;
        for (const row of attendance) {
          if (!guild.available || !guild.client.isReady()) {
            failed++;
            continue;
          }
          // Recheck voice immediately before composing each team's reminder.
          const messages = manualAttendanceMessages(
            game,
            row,
            (id) => guild.voiceStates.cache.get(id)?.channelId !== row.voice.id
          );
          for (const message of messages) {
            try {
              await interaction.followUp(message);
            } catch {
              failed++;
            }
          }
        }
        if (failed)
          await interaction.editReply({
            content: [
              `Attendance checked, but ${failed} notification(s) could not be confirmed.`,
              ...warnings,
            ]
              .join("\n")
              .slice(0, 2000),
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
