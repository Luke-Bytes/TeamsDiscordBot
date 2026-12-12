import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  MessageFlags,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  User,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import { PermissionsUtil } from "../util/PermissionsUtil.js";
import { CurrentGameManager } from "../logic/CurrentGameManager.js";
import { Team } from "@prisma/client";
import TeamCommand from "../commands/TeamCommand";
import { ConfigManager } from "../ConfigManager";
import { discordErrorCode } from "../util/DiscordFailures";
import { unregistrationEasterEgg } from "../logic/EasterEggs";

const UNREGISTER_BUTTON = "fw-unregister:";

export function unregisterButton(gameToken: string): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(UNREGISTER_BUTTON + gameToken)
    .setLabel("Unregister")
    .setStyle(ButtonStyle.Danger);
}

export default class UnregisterCommand implements Command {
  public data: SlashCommandBuilder;
  public name = "unregister";
  public description = "Unregister from the announced game!";
  public buttonIds = [UNREGISTER_BUTTON];

  private readonly teamCommand: TeamCommand;

  constructor(teamCommand: TeamCommand) {
    this.teamCommand = teamCommand;
    this.data = new SlashCommandBuilder()
      .setName(this.name)
      .setDescription(this.description)
      .addUserOption((option) =>
        option
          .setName("discorduser")
          .setDescription("The Discord user to unregister (organisers only)")
          .setRequired(false)
      ) as SlashCommandBuilder;
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.unregister(
      interaction,
      interaction.options.getUser("discorduser") || interaction.user
    );
  }

  async handleButtonPress(interaction: ButtonInteraction): Promise<void> {
    await this.unregister(
      interaction,
      interaction.user,
      interaction.customId.slice(UNREGISTER_BUTTON.length)
    );
  }

  private async unregister(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    targetUser: User,
    expectedToken?: string
  ): Promise<void> {
    if (
      !PermissionsUtil.isChannel(
        { channelId: interaction.channelId ?? undefined },
        "registration"
      )
    ) {
      await interaction.reply({
        content: "You can only unregister in the registration channel.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const game = CurrentGameManager.getCurrentGame();
    const token = game.getLifecycleToken();
    if (expectedToken !== undefined && expectedToken !== token) {
      await interaction.reply({
        content:
          "This announcement is no longer active. Please use the latest announcement or /unregister.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!game.announced) {
      await interaction.reply({
        content: "No game has been announced yet!",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (
      !PermissionsUtil.hasRole(
        interaction.guild?.members.cache.get(interaction.user.id),
        "organiserRole"
      ) &&
      interaction.user.id !== targetUser.id
    ) {
      await interaction.reply({
        content: "You do not have permission to unregister other users.",
      });
      return;
    }

    const discordUserId = targetUser.id;
    const discordUserName = targetUser.username;

    const isRegistered = CurrentGameManager.getCurrentGame()
      .getPlayers()
      .some((player) => player.discordSnowflake === discordUserId);

    if (!isRegistered) {
      await interaction.reply({
        content:
          expectedToken !== undefined
            ? "You are not registered for the announced game."
            : `${discordUserName} is not registered for the announced game.`,
        ...(expectedToken !== undefined
          ? { flags: MessageFlags.Ephemeral }
          : {}),
      });
      return;
    }

    if (expectedToken === undefined) await interaction.deferReply();
    else await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const userTeam = Object.keys(game.teams).find((team) =>
      game.teams[team as Team].some(
        (player) => player.discordSnowflake === discordUserId
      )
    );

    // Penalty warnings do not create a punishment record: leave discipline
    // to the established organiser workflow, not a misleading promise.
    const policyWarning = this.teamCommand.isTeamPickingSessionActive()
      ? " This was during team picking and may be reviewed by organisers."
      : userTeam && userTeam !== "UNDECIDED" && game.teamsDecidedBy
        ? " Teams were already decided; organisers may review this withdrawal."
        : "";

    let draftSyncFailed = false;
    const result = await this.teamCommand.runRosterOperation(async () => {
      if (!game.announced || game.getLifecycleToken() !== token) {
        return {
          error:
            "The announced game changed before unregistering. Please check the roster.",
        };
      }
      const removed = await game.removePlayerByDiscordId(discordUserId);
      if (!removed?.error) {
        const session = this.teamCommand.teamPickingSession;
        try {
          await session?.handleUnregister?.(discordUserId);
        } catch (error) {
          draftSyncFailed = true;
          console.error(
            `Unregister draft sync failed member=${discordUserId}`,
            error
          );
        }
      }
      return removed;
    });

    if (!result?.error) {
      const warnings: string[] = draftSyncFailed
        ? [
            "The team-picking display could not be updated; ask an organiser to check it.",
          ]
        : [];
      try {
        const member = await interaction.guild?.members.fetch(discordUserId);
        if (member) {
          const roles = ConfigManager.getConfig().roles;
          for (const roleId of [
            roles.captainRole,
            roles.redTeamRole,
            roles.blueTeamRole,
          ].filter(Boolean)) {
            try {
              await member.roles.remove(roleId);
            } catch (error) {
              console.error(
                `Unregister role cleanup failed member=${discordUserId} role=${roleId}`,
                error
              );
              warnings.push("Discord roles could not be fully cleaned up.");
            }
          }
        }
      } catch (error) {
        if (discordErrorCode(error) !== 10007) {
          console.warn(
            `Unregister member lookup failed member=${discordUserId}`,
            error
          );
          warnings.push("Discord member/role cleanup was unavailable.");
        }
      }
      const message =
        interaction.user.id === targetUser.id
          ? "You have successfully unregistered from the game!"
          : `${discordUserName} has been successfully unregistered.`;
      const easterEgg =
        interaction.user.id === targetUser.id && !warnings.length
          ? unregistrationEasterEgg()
          : "";
      await interaction.editReply({
        content:
          [message + policyWarning, ...new Set(warnings)].join(" ") + easterEgg,
      });
    } else {
      await interaction.editReply({
        content: result?.error || "An unexpected error occurred.",
      });
    }
  }
}
