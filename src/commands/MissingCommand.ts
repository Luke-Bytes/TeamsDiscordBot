import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  MessageFlags,
  ButtonInteraction,
  ButtonBuilder,
  ButtonStyle,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import { checkMissingPlayersInVC } from "../util/Utils";
import { PermissionsUtil } from "../util/PermissionsUtil";
import {
  eventMissing,
  manualAttendanceMessages,
} from "../logic/EventGameAttendance";
import { eventRequestMessage } from "../logic/EventRequestError";
import { GameInstance } from "../database/GameInstance";
import { Channels } from "../Channels";
import { fetchGuildMember } from "../util/DiscordFailures";

export const MISSING_ATTENDANCE_ROUTE = "ux:fwattendance:check:";

export function attendanceButton(token: string) {
  return new ButtonBuilder()
    .setCustomId(MISSING_ATTENDANCE_ROUTE + token)
    .setLabel("Check Attendance")
    .setStyle(ButtonStyle.Secondary);
}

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
  interactionNamespace = "ux:fwattendance:" as const;
  buttonIds = [MISSING_ATTENDANCE_ROUTE];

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

    await this.checkNormalAttendance(
      interaction,
      team,
      GameInstance.getInstance().getLifecycleToken()
    );
  }

  async handleButtonPress(interaction: ButtonInteraction) {
    const game = GameInstance.getInstance();
    const token = interaction.customId.slice(MISSING_ATTENDANCE_ROUTE.length);
    const team = (["RED", "BLUE"] as const).find(
      (side) =>
        game.getCaptainOfTeam(side)?.discordSnowflake === interaction.user.id
    );
    if (
      token !== game.getLifecycleToken() ||
      !team ||
      !game.announced ||
      game.isFinished ||
      game.isRestarting
    ) {
      await interaction.reply({
        content:
          "This attendance control has expired or you are no longer a captain.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await this.checkNormalAttendance(interaction, team, token);
  }

  private async checkNormalAttendance(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    team: "RED" | "BLUE",
    token: string
  ) {
    const game = GameInstance.getInstance();
    const guild = interaction.guild;
    // Cross-team organiser checks are private. Captain panel checks are
    // private even when opened from the game feed, not a recruitment ping.
    const inTeamChat = PermissionsUtil.isChannel(
      interaction,
      team === "RED" ? "redTeamChat" : "blueTeamChat"
    );
    const privateReply = !inTeamChat || interaction.isButton();
    await interaction.deferReply(
      privateReply ? { flags: MessageFlags.Ephemeral } : {}
    );
    const member = guild
      ? await fetchGuildMember(guild, interaction.user.id).catch(() => null)
      : null;
    const organiser = PermissionsUtil.hasRole(
      member ?? undefined,
      "organiserRole"
    );
    const ownTeam = game
      .getPlayersOfTeam(team)
      .some((player) => player.discordSnowflake === interaction.user.id);
    if (
      !guild ||
      (Channels.gameFeed?.guild && guild.id !== Channels.gameFeed.guild.id) ||
      !member ||
      token !== game.getLifecycleToken() ||
      game.isRestarting ||
      (!organiser &&
        (!ownTeam ||
          (!inTeamChat &&
            game.getCaptainOfTeam(team)?.discordSnowflake !== member.id))) ||
      (interaction.isButton() &&
        game.getCaptainOfTeam(team)?.discordSnowflake !== member.id)
    ) {
      await interaction.editReply(
        "You can only check your own team's attendance, or check another team as an organiser."
      );
      return;
    }
    await checkMissingPlayersInVC(guild, team, async (msg) => {
      await interaction.editReply({
        content: msg,
        allowedMentions: {
          parse: [],
          users: privateReply
            ? []
            : game
                .getPlayersOfTeam(team)
                .map((player) => player.discordSnowflake),
        },
      });
    });
  }
}
