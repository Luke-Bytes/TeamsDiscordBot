import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ModalBuilder,
  ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
  User,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import { PermissionsUtil } from "../util/PermissionsUtil.js";
import { CurrentGameManager } from "../logic/CurrentGameManager.js";
import { prismaClient } from "../database/prismaClient";
import { RegistrationIdentity } from "../database/RegistrationIdentity";
import { fetchGuildMember } from "../util/DiscordFailures";
import TeamCommand from "../commands/TeamCommand";
import { DraftTeamPickingSession } from "../logic/teams/DraftTeamPickingSession";
import { escapeText, withTimeout } from "../util/Utils";
import { PrismaUtils } from "../util/PrismaUtils";
import { syncRegistrationNickname } from "../util/AutoNickname";
import { deliverScenarioRegistrationPrompt } from "../logic/scenarios/ScenarioPromptDelivery";
import { registrationEasterEgg } from "../logic/EasterEggs";
import { RegistrationMilestones } from "../logic/RegistrationMilestones";

const REGISTER_BUTTON = "fw-register:";
const REGISTER_MODAL = "fw-register-ign:";
const IGN_FIELD = "ign";

type RegistrationInteraction =
  | ChatInputCommandInteraction
  | ButtonInteraction
  | ModalSubmitInteraction;

export function registrationButton(
  gameToken: string
): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(REGISTER_BUTTON + gameToken)
      .setLabel("Register")
      .setStyle(ButtonStyle.Success)
  );
}

export default class RegisterCommand implements Command {
  public data: SlashCommandBuilder;
  public name = "register";
  public description = "Register for friendly war!";
  public buttonIds = [REGISTER_BUTTON];
  public modalIds = [REGISTER_MODAL];
  private readonly teamCommand: TeamCommand;
  private readonly milestones = new RegistrationMilestones();

  constructor(teamCommand: TeamCommand) {
    this.teamCommand = teamCommand;
    this.data = new SlashCommandBuilder()
      .setName(this.name)
      .setDescription(this.description)
      .addStringOption((option) =>
        option
          .setName("ingamename")
          .setDescription("The in-game name to register")
          .setRequired(false)
      )
      .addUserOption((option) =>
        option
          .setName("discorduser")
          .setDescription("The Discord user to register (organisers only)")
          .setRequired(false)
      ) as SlashCommandBuilder;
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.register(
      interaction,
      interaction.options.getString("ingamename"),
      interaction.options.getUser("discorduser") || interaction.user
    );
  }

  async handleButtonPress(interaction: ButtonInteraction): Promise<void> {
    const token = interaction.customId.slice(REGISTER_BUTTON.length);
    if (!(await this.checkRegistrationContext(interaction, token))) return;
    const game = CurrentGameManager.getCurrentGame();
    if (
      game.getPlayers().some((p) => p.discordSnowflake === interaction.user.id)
    ) {
      await interaction.reply({
        content: "You have already registered for the announced game!",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // A modal must be the initial response; leave time to acknowledge Discord.
    let player;
    try {
      player = await withTimeout(
        prismaClient.player.byDiscordSnowflake(interaction.user.id),
        1500
      );
    } catch {
      await interaction.reply({
        content:
          "Unable to check your saved Minecraft account right now. Please try again or use /register.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!(await this.checkRegistrationContext(interaction, token))) return;
    if (player?.primaryMinecraftAccount) {
      await this.register(interaction, null, interaction.user, token);
      return;
    }

    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(REGISTER_MODAL + token)
        .setTitle("Register for Friendly Wars")
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId(IGN_FIELD)
              .setLabel("Minecraft in-game name (IGN)")
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMaxLength(16)
          )
        )
    );
  }

  async handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    await this.register(
      interaction,
      interaction.fields.getTextInputValue(IGN_FIELD).trim(),
      interaction.user,
      interaction.customId.slice(REGISTER_MODAL.length)
    );
  }

  private async checkRegistrationContext(
    interaction: RegistrationInteraction,
    expectedToken?: string
  ): Promise<boolean> {
    if (
      !PermissionsUtil.isChannel(
        { channelId: interaction.channelId ?? undefined },
        "registration"
      )
    ) {
      await interaction.reply({
        content: "You can only register in the registration channel.",
        flags: MessageFlags.Ephemeral,
      });
      return false;
    }

    const game = CurrentGameManager.getCurrentGame();
    if (
      expectedToken !== undefined &&
      game.getLifecycleToken() !== expectedToken
    ) {
      await interaction.reply({
        content:
          "This announcement is no longer active. Please use the latest announcement or /register.",
        flags: MessageFlags.Ephemeral,
      });
      return false;
    }
    if (!game.announced) {
      await interaction.reply({
        content: "No game has been announced yet!",
        flags: MessageFlags.Ephemeral,
      });
      return false;
    }
    return true;
  }

  private async register(
    interaction: RegistrationInteraction,
    inGameNameOption: string | null,
    targetUser: User,
    expectedToken?: string
  ): Promise<void> {
    const game = CurrentGameManager.getCurrentGame();
    const gameToken = expectedToken ?? game.getLifecycleToken();
    if (!(await this.checkRegistrationContext(interaction, gameToken))) return;
    if (expectedToken === undefined) await interaction.deferReply();
    else await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const discordUserId = targetUser.id;
    const discordUserName = targetUser.username;
    const safeDiscordUserName = escapeText(discordUserName);

    const member = interaction.guild?.members.cache.get(interaction.user.id);
    if (
      !PermissionsUtil.hasRole(member, "organiserRole") &&
      interaction.user.id !== targetUser.id
    ) {
      await interaction.editReply({
        content: "You do not have permission to register other users.",
      });
      return;
    }

    if (!interaction.guild) {
      await interaction.editReply({
        content: "Registration requires a Discord server.",
      });
      return;
    }
    try {
      if (!(await fetchGuildMember(interaction.guild, discordUserId))) {
        await interaction.editReply({
          content: "That user is no longer a member of this server.",
        });
        return;
      }
    } catch (error) {
      console.error(
        `Registration membership check failed member=${discordUserId}`,
        error
      );
      await interaction.editReply({
        content: "Cannot verify Discord membership right now. Please retry.",
      });
      return;
    }

    if (!game.announced || game.getLifecycleToken() !== gameToken) {
      await interaction.editReply({
        content:
          "The announced game changed. Please check the roster before registering again.",
      });
      return;
    }
    await PrismaUtils.updatePunishmentsForExpiry();
    const player = await prismaClient.player.byDiscordSnowflake(discordUserId);

    if (player) {
      const punishment = await PrismaUtils.registrationPunishmentError(
        player.id
      );
      if (punishment) {
        await interaction.editReply({ content: punishment });
        return;
      }
    }
    if (game.getPlayers().some((p) => p.discordSnowflake === discordUserId)) {
      await interaction.editReply({
        content: "You have already registered for the announced game!",
      });
      return;
    }

    const hasStoredIgn = Boolean(player?.primaryMinecraftAccount);
    if (!inGameNameOption && !hasStoredIgn) {
      await interaction.editReply({
        content:
          "You have not registered before. Please specify your in-game name with `/register <ingamename>`. Note, you must use the discord command box prompt!\nhttps://i.imgur.com/UIVbtqp.mp4",
      });
      return;
    }

    // Prepare UUID evidence before entering the roster lock; the current name
    // is resolved at commit, after membership verification.
    const prepared = await RegistrationIdentity.prepare(
      discordUserId,
      gameToken,
      player,
      inGameNameOption ?? ""
    );
    if ("error" in prepared) {
      await interaction.editReply({ content: prepared.error });
      return;
    }
    const { identity } = prepared;
    const validatedIgn = identity.ign;

    // Check if this user/UUID is already registered for the announced game
    if (!game.announced || game.getLifecycleToken() !== gameToken) {
      await interaction.editReply({
        content:
          "The announced game changed. Please check the roster before registering again.",
      });
      return;
    }
    const isAlreadyRegistered = game
      .getPlayers()
      .some(
        (existingPlayer) =>
          existingPlayer.discordSnowflake === discordUserId ||
          existingPlayer.primaryMinecraftAccount?.toLowerCase() ===
            identity.uuid.toLowerCase()
      );

    if (isAlreadyRegistered) {
      await interaction.editReply({
        content: "You have already registered for the announced game!",
      });
      return;
    }

    let result;
    let registrationCommitted = false;
    let registeredAt: number | undefined;
    try {
      result = await this.teamCommand.runRosterOperation(async () => {
        // I/O or game shutdown may have replaced the announcement while waiting.
        if (!game.announced || game.getLifecycleToken() !== gameToken) {
          return {
            error:
              "The announced game changed. Please check the roster before registering again.",
          } as const;
        }
        // Recheck immediately before committing after Mojang/DB I/O.
        if (!(await fetchGuildMember(interaction.guild!, discordUserId))) {
          return {
            error: "That user left the server before registration completed.",
          } as const;
        }
        if (!game.announced || game.getLifecycleToken() !== gameToken) {
          return {
            error:
              "The announced game changed. Please check the roster before registering again.",
          } as const;
        }
        const added = await game.addPlayerByDiscordId(
          discordUserId,
          validatedIgn,
          identity,
          this.teamCommand.isTeamPickingSessionActive()
        );
        const session = this.teamCommand.teamPickingSession;
        if (added.error === false) {
          registrationCommitted = true;
          registeredAt = Date.now();
        }
        if (
          added.error === false &&
          game.getLifecycleToken() === gameToken &&
          session instanceof DraftTeamPickingSession &&
          !session.latePickingStarted
        ) {
          await session.registerLateSignup(added.playerInstance);
        }
        return added;
      });
    } catch (error) {
      console.error(
        `Registration workflow failed member=${discordUserId} committed=${registrationCommitted}`,
        error
      );
      await interaction.editReply({
        content: registrationCommitted
          ? "Registration succeeded, but the draft display could not be updated. Ask an organiser to check the team-picking session."
          : "Unable to verify membership or save registration right now. Check current registrations before retrying.",
      });
      return;
    }

    if (result.error !== false) {
      await interaction.editReply({
        content: result.error,
      });
      return;
    }

    if (game.getLifecycleToken() !== gameToken || !game.announced) {
      await interaction.editReply({
        content:
          "The game changed while you were registering. Please check the current announcement.",
      });
      return;
    }

    // Use the latest verified IGN committed to the roster, not an input alias.
    // Nickname updates are best-effort and never invalidate a registration.
    const resolvedUsername = result.playerInstance.ignUsed ?? validatedIgn;
    const nicknameResult = await syncRegistrationNickname(
      interaction.guild,
      discordUserId,
      resolvedUsername,
      result.playerInstance.playerId
    );
    if (game.getLifecycleToken() !== gameToken || !game.announced) {
      await interaction.editReply({
        content:
          "The game changed while you were registering. Please check the current announcement.",
      });
      return;
    }
    const nicknameNote =
      (nicknameResult === "failed"
        ? " The server nickname could not be updated; registration still succeeded."
        : "") +
      (result.scenarioWarning
        ? " Scenario synchronisation failed; ask an organiser to review the scenario."
        : "");

    // late signups
    const shouldNudgeIgn =
      Boolean(inGameNameOption) &&
      hasStoredIgn &&
      interaction.user.id === targetUser.id;
    const ignNudge = shouldNudgeIgn
      ? " You don't need to type your IGN next time."
      : "";

    let easterEgg = "";
    if (interaction.user.id === targetUser.id && !nicknameNote) {
      easterEgg = registrationEasterEgg(game.startTime, registeredAt);
      const milestones = await this.milestones.getLines(
        result.playerInstance,
        !game.isRelaxedSeason
      );
      if (game.getLifecycleToken() !== gameToken || !game.announced) {
        await interaction.editReply({
          content:
            "The game changed while you were registering. Please check the current announcement.",
        });
        return;
      }
      if (milestones.length) easterEgg += "\n" + milestones.join("\n");
    }

    if (this.teamCommand.isTeamPickingSessionActive()) {
      if (interaction.user.id === targetUser.id) {
        await interaction.editReply({
          content: `You have successfully registered as \`${resolvedUsername}\` but please note this is a late sign-up as team picking is currently ongoing. You may be unable to play.${ignNudge}${nicknameNote}${easterEgg}`,
        });
      } else {
        await interaction.editReply({
          content: `${safeDiscordUserName} has been successfully registered as \`${resolvedUsername}\`, but it's a late sign-up during team picking.${nicknameNote}`,
        });
      }
      await deliverScenarioRegistrationPrompt(
        interaction,
        game,
        discordUserId,
        gameToken
      );
      return;
    }

    if (CurrentGameManager.getCurrentGame().teamsDecidedBy !== null) {
      if (interaction.user.id === targetUser.id) {
        await interaction.editReply({
          content: `You have successfully registered as \`${resolvedUsername}\` but please note this is a late sign-up as team picking has been completed. You may be unable to play.${ignNudge}${nicknameNote}${easterEgg}`,
        });
      } else {
        await interaction.editReply({
          content: `${safeDiscordUserName} has been successfully registered as \`${resolvedUsername}\`, but it's a late sign-up post team picking.${nicknameNote}`,
        });
      }
      await deliverScenarioRegistrationPrompt(
        interaction,
        game,
        discordUserId,
        gameToken
      );
      return;
    }

    const electionNote =
      game.scenarios.selectedId === "peoples-captains"
        ? game.scenarios.phase === "collecting" &&
          !game.scenarios.snapshot()?.data.slate
          ? " Everyone who registers can be elected captain. Look out for your private ballot!"
          : " The captain election has already reached its voting or review stage; late registrations may require organiser review."
        : "";
    // success messages
    if (interaction.user.id === targetUser.id) {
      await interaction.editReply({
        content: `You have successfully registered as \`${resolvedUsername}\`!${ignNudge}${nicknameNote}${electionNote}${easterEgg}`,
      });
    } else {
      await interaction.editReply({
        content: `${safeDiscordUserName} has been successfully registered as \`${resolvedUsername}\`!${nicknameNote}${electionNote}`,
      });
    }
    await deliverScenarioRegistrationPrompt(
      interaction,
      game,
      discordUserId,
      gameToken
    );
  }
}
