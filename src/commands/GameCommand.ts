import {
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  Guild,
  GuildMember,
  Message,
  ButtonInteraction,
  TextChannel,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  MessageFlags,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import { ConfigManager } from "../ConfigManager";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { GameInstance } from "../database/GameInstance";
import { CurrentGameManager } from "../logic/CurrentGameManager";
import { cleanUpAfterGame } from "../logic/GameEndCleanUp";
import { MatchRecoveryGate } from "../logic/MatchRecoveryGate";
import { formatGameDiagnostics } from "../logic/GameDiagnostics";
import { DiscordUtil } from "../util/DiscordUtil";
import { checkMissingPlayersInVC, formatTeamIGNs } from "../util/Utils";
import {
  parsePlanText,
  TeamPlanRecord,
  TeamPlanSource,
} from "../util/PlanUtil";
import CaptainPlanDMManager from "../logic/CaptainPlanDMManager";
import {
  discordErrorCode,
  fetchGuildMember,
  fetchGuildMembers,
} from "../util/DiscordFailures";
import { syncTeamRole } from "../util/TeamRoleSync";
import TeamCommand from "./TeamCommand";
import {
  configureHexPool,
  reportUnavailableClass,
} from "../logic/scenarios/classHex/ClassHex";
import { scenarioDashboard } from "../logic/scenarios/ScenarioDashboard";
import {
  scenarioGuide,
  GUIDE_MENU_ID,
  GUIDE_OPEN_ID,
  handleScenarioGuideMenu,
  handleScenarioGuideButton,
} from "../logic/scenarios/ScenarioGuide";
import { clearScenarioInformation } from "../logic/scenarios/ScenarioAnnouncementInformation";
import {
  deliverScenarioAction,
  recoverPrivateScenarioInteraction,
} from "../logic/scenarios/ScenarioPromptDelivery";
import { Channels } from "../Channels";
import { mvpVotingRow } from "./MVPCommand";
import {
  consumeFinalisation,
  finalisationPrompt,
  GAME_END_ROUTE,
  GAME_FINALISE_ROUTE,
  GAME_FINALISE_CONFIRM_ROUTE,
  GAME_RESULT_NAMESPACE,
  gameResultRow,
} from "./NormalGameResultControls";

export const GAME_START_BUTTON_ID = "game-start-confirm";

function smallTeamStartId(game: GameInstance): string {
  return `${GAME_START_BUTTON_ID}:${game.getLifecycleToken()}:small:${game.teams.RED.length}:${game.teams.BLUE.length}`;
}

function hasSmallTeam(game: GameInstance): boolean {
  return game.teams.RED.length === 1 || game.teams.BLUE.length === 1;
}

function createSmallTeamStartPrompt(game: GameInstance, content = "") {
  return {
    content: `${content ? content + "\n" : ""}⚠️ One or both teams have only one player (RED: ${game.teams.RED.length}, BLUE: ${game.teams.BLUE.length}). Is this intentional? Confirm to start anyway.`,
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(smallTeamStartId(game))
          .setLabel("Confirm Small Teams & Start")
          .setStyle(ButtonStyle.Danger)
      ),
    ],
  };
}

export function createGameStartPrompt(content = "Start game?") {
  const game = GameInstance.getInstance();
  const block = game.scenarios.startBlock();
  if (block) return { content: `Teams selected. ${block}`, components: [] };
  if (game.hasFinalizedPlayableTeams() && hasSmallTeam(game))
    return createSmallTeamStartPrompt(game, content);
  return {
    content,
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            `${GAME_START_BUTTON_ID}:${GameInstance.getInstance().getLifecycleToken()}`
          )
          .setLabel("Start Game")
          .setStyle(ButtonStyle.Success)
      ),
    ],
  };
}

export default class GameCommand implements Command {
  data = new SlashCommandBuilder()
    .setName("game")
    .setDescription("Manage game sessions")
    .addSubcommand((sub) =>
      sub.setName("start").setDescription("Move players to team vcs")
    )
    .addSubcommand((sub) =>
      sub
        .setName("diagnostics")
        .setDescription("Organiser-only, read-only game status")
    )
    .addSubcommand((sub) =>
      sub
        .setName("end")
        .setDescription("Move players to 1 vc and start MVP vote")
    )
    .addSubcommand((sub) =>
      sub
        .setName("shutdown")
        .setDescription("Save the game results and clean up")
    )
    .addSubcommandGroup((group) =>
      group
        .setName("scenario")
        .setDescription("Friendly Wars scenarios")
        .addSubcommand((sub) =>
          sub
            .setName("guide")
            .setDescription("Browse all Friendly Wars scenarios")
        )
        .addSubcommand((sub) =>
          sub
            .setName("status")
            .setDescription("Organiser scenario activation status")
        )
        .addSubcommand((sub) =>
          sub
            .setName("start")
            .setDescription("Start the next eligible scenario stage")
            .addStringOption((option) =>
              option
                .setName("stage")
                .setDescription("Stage ID (optional)")
                .setRequired(false)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("resume")
            .setDescription("Resume a scenario paused for organiser review")
        )
        .addSubcommand((sub) =>
          sub
            .setName("open")
            .setDescription(
              "Open your private scenario interaction or resend to a player"
            )
            .addUserOption((option) =>
              option
                .setName("user")
                .setDescription(
                  "Organiser only: send a private prompt to this player"
                )
                .setRequired(false)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("pool")
            .setDescription("Organiser: approve the Cursed Classes pool")
            .addStringOption((option) =>
              option
                .setName("classes")
                .setDescription("At least three valid classes, comma-separated")
                .setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("report-class")
            .setDescription(
              "Report that your assigned cursed class is unavailable"
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("cancel")
            .setDescription(
              "Organiser: cancel the selected scenario before match start"
            )
        )
    );

  name = "game";
  description = "Manage game session";
  private captainPlanDMManager: CaptainPlanDMManager;

  constructor(captainPlanDMManager = new CaptainPlanDMManager()) {
    this.captainPlanDMManager = captainPlanDMManager;
  }

  interactionNamespace = GAME_RESULT_NAMESPACE;
  get buttonIds(): string[] {
    return [
      GAME_END_ROUTE,
      GAME_FINALISE_ROUTE,
      GAME_FINALISE_CONFIRM_ROUTE,
      GUIDE_OPEN_ID,
      GAME_START_BUTTON_ID,
      ...this.captainPlanDMManager.buttonIds,
    ];
  }

  public selectMenuIds = [GUIDE_MENU_ID];
  public handleSelectMenu = handleScenarioGuideMenu;

  public isAwaitingCaptainPlan(userId: string): boolean {
    return this.captainPlanDMManager.hasPendingSession(userId);
  }

  async execute(interaction: ChatInputCommandInteraction) {
    const subCommand = interaction.options.getSubcommand();
    if (interaction.options.getSubcommandGroup?.(false) === "scenario") {
      if (subCommand === "guide") {
        await interaction.reply(scenarioGuide()!);
        return;
      }
      const game = GameInstance.getInstance();
      const token = game.getLifecycleToken();
      const revision = game.scenarios.controlRevision;
      const assertCurrent = () => {
        if (
          token !== game.getLifecycleToken() ||
          revision !== game.scenarios.controlRevision
        )
          throw new Error("The scenario has changed. Run the command again.");
      };
      const gameGuild = Channels.gameFeed?.guild ?? Channels.teamPicking?.guild;
      if (
        !interaction.guild ||
        (gameGuild && interaction.guild.id !== gameGuild.id)
      ) {
        await interaction.reply({
          content: "Use this scenario command in the current game server.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (subCommand === "open") {
        const target = interaction.options.getUser?.("user");
        if (target && target.id !== interaction.user.id) {
          const guild = interaction.guild;
          const member = guild
            ? await fetchGuildMember(guild, interaction.user.id).catch(
                () => undefined
              )
            : undefined;
          if (
            !guild ||
            (Channels.gameFeed?.guild &&
              guild.id !== Channels.gameFeed.guild.id) ||
            !PermissionsUtil.hasRole(member ?? undefined, "organiserRole")
          ) {
            await interaction.reply({
              content: "Only organisers can resend another player's prompt.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          if (
            token !== game.getLifecycleToken() ||
            revision !== game.scenarios.controlRevision
          ) {
            await interaction.editReply(
              "The scenario has changed. Run the command again."
            );
            return;
          }
          // A targeted resend result could reveal DM eligibility or a secret mission-claim role.
          if (game.scenarios.selectedId === "the-impostors") {
            await interaction.editReply(
              "For The Impostors, ask everyone to use /game scenario open privately. Individual resends are unavailable to protect secret roles."
            );
            return;
          }
          const outcome = await deliverScenarioAction(
            game,
            target.id,
            interaction.client
          );
          await interaction.editReply(
            outcome === "delivered"
              ? "Private prompt sent to the player."
              : outcome === "failed"
                ? "DM delivery failed. Ask the player to use /game scenario open in the server."
                : "No eligible interaction is currently available for that player."
          );
          return;
        }
        if (
          !interaction.guild ||
          (Channels.gameFeed?.guild &&
            interaction.guild.id !== Channels.gameFeed.guild.id) ||
          !game
            .getPlayers()
            .some((p) => p.discordSnowflake === interaction.user.id)
        ) {
          await interaction.reply({
            content:
              "You must be registered in the current game to open a private scenario interaction.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        try {
          const prompt = await game.scenarios.reopenAction(interaction.user.id);
          if (
            token !== game.getLifecycleToken() ||
            !game
              .getPlayers()
              .some((p) => p.discordSnowflake === interaction.user.id)
          )
            throw new Error("Scenario changed");
          if (!prompt) {
            await interaction.reply({
              content:
                "There’s nothing for you to fill in right now. Register first if you haven’t already, and keep an eye on the game feed.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          await interaction.reply({ ...prompt, flags: MessageFlags.Ephemeral });
          if (token === game.getLifecycleToken())
            game.scenarios.markPromptDelivered(interaction.user.id);
        } catch {
          if (token === game.getLifecycleToken())
            game.scenarios.markPromptFailed(interaction.user.id);
          await recoverPrivateScenarioInteraction(
            interaction,
            "The private scenario prompt could not be displayed. Use /game scenario open to try again."
          );
        }
        return;
      }
      if (subCommand === "report-class") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          const report = async () => {
            assertCurrent();
            return reportUnavailableClass(game, interaction.user.id);
          };
          const result = TeamCommand.instance
            ? await TeamCommand.instance.runRosterOperation(report)
            : await report();
          await interaction.editReply(result);
          await DiscordUtil.sendMessage(
            "gameFeed",
            "⚠️ Cursed Classes availability has been challenged. Organisers must resolve it before game start."
          );
        } catch (error) {
          await interaction.editReply(
            error instanceof Error
              ? error.message
              : "Could not report class availability."
          );
        }
        return;
      }
      let organiser = false;
      try {
        organiser = PermissionsUtil.hasRole(
          (await fetchGuildMember(interaction.guild, interaction.user.id)) ??
            undefined,
          "organiserRole"
        );
      } catch {
        /* Deny if membership cannot be verified. */
      }
      if (!organiser) {
        await interaction.reply({
          content: "Only organisers have permission to manage scenarios.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const assertOrganiserCurrent = async () => {
        if (
          !PermissionsUtil.hasRole(
            (await fetchGuildMember(interaction.guild!, interaction.user.id)) ??
              undefined,
            "organiserRole"
          )
        )
          throw new Error("Your organiser permission is no longer available.");
        assertCurrent();
      };
      if (subCommand === "pool") {
        try {
          const configure = async () => {
            await assertOrganiserCurrent();
            return configureHexPool(
              game,
              interaction.options.getString("classes", true),
              interaction.user.id
            );
          };
          const classes = TeamCommand.instance
            ? await TeamCommand.instance.runRosterOperation(configure)
            : await configure();
          await interaction.reply({
            content: `Reviewed Cursed Classes pool saved: ${classes.join(", ")}. Assignments open automatically once teams and captains are ready.`,
            flags: MessageFlags.Ephemeral,
          });
          if (
            token === game.getLifecycleToken() &&
            game.hasFinalizedPlayableTeams() &&
            game.getCaptainOfTeam("RED") &&
            game.getCaptainOfTeam("BLUE")
          )
            await game.scenarios.activateType(
              "on_teams_finalized",
              interaction.guild
            );
        } catch (error) {
          await interaction.reply({
            content:
              error instanceof Error
                ? error.message
                : "Cannot approve class pool.",
            flags: MessageFlags.Ephemeral,
          });
        }
        return;
      }
      if (subCommand === "cancel") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          const cancel = async () => {
            await assertOrganiserCurrent();
            if (game.getGameStartStatus() !== "idle" || game.isFinished)
              throw new Error(
                "Scenario cancellation is only available before match start."
              );
            if (TeamCommand.instance?.isTeamPickingSessionActive())
              throw new Error(
                "Cancel the active team-picking preview/session first."
              );
            const previous = game.scenarios.definition?.name;
            if (!previous) throw new Error("No scenario to cancel.");
            await game.scenarios.cancel();
            return previous;
          };
          const previous = TeamCommand.instance
            ? await TeamCommand.instance.runRosterOperation(cancel)
            : await cancel();
          await clearScenarioInformation(game, token, previous);
          await DiscordUtil.sendMessage(
            "gameFeed",
            `⚠️ An organiser cancelled ${previous}. Existing finalized teams remain unchanged.`
          );
          await interaction.editReply(
            "Scenario cancelled. Check current teams, captains and roles before starting."
          );
        } catch (error) {
          await interaction.editReply(
            error instanceof Error ? error.message : "Cancellation failed."
          );
        }
        return;
      }
      if (subCommand === "status") {
        await interaction.reply({
          ...scenarioDashboard(game),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (subCommand === "resume") {
        try {
          const resume = async () => {
            await assertOrganiserCurrent();
            return game.scenarios.resumeAfterReview(
              interaction.guild ?? undefined
            );
          };
          if (TeamCommand.instance)
            await TeamCommand.instance.runRosterOperation(resume);
          else await resume();
          await interaction.reply({
            content:
              game.scenarios.selectedId === "peoples-captains" &&
              game.scenarios.snapshot()?.data.slate
                ? "Election resumed with the same ballots and votes. Players can use /game scenario open for fresh controls. Check status for the voting deadline or manual close."
                : "Scenario resumed for organiser-controlled recovery. Timers and old prompts were not replayed. Inspect status and start an eligible stage manually.",
            flags: MessageFlags.Ephemeral,
          });
        } catch (error) {
          await interaction.reply({
            content:
              error instanceof Error
                ? error.message
                : "Cannot resume scenario.",
            flags: MessageFlags.Ephemeral,
          });
        }
        return;
      }
      if (subCommand === "start") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          assertCurrent();
          await interaction.editReply(
            await game.scenarios.startNextManualTrigger(
              interaction.options.getString("stage") ?? undefined,
              interaction.guild!,
              interaction.user.id
            )
          );
        } catch (error) {
          await interaction.editReply(
            error instanceof Error
              ? error.message
              : "Scenario stage could not start."
          );
        }
        return;
      }
    }

    const isAuthorized = await PermissionsUtil.isUserAuthorised(interaction);
    if (!isAuthorized) return;
    const guild = interaction.guild!;
    const gameInstance = GameInstance.getInstance();
    switch (subCommand) {
      case "diagnostics":
        await interaction.reply({
          content: formatGameDiagnostics(gameInstance),
          flags: MessageFlags.Ephemeral,
        });
        break;

      case "start":
        {
          await interaction.deferReply();
          try {
            const attempt = await this.startGameWithRosterLock(
              guild,
              interaction.client,
              gameInstance
            );
            await interaction.editReply(
              typeof attempt !== "string"
                ? attempt
                : attempt === "acquired"
                  ? "Game will begin soon! Roles assigned and players moved to VCs."
                  : this.getStartRejectionMessage(attempt)
            );
          } catch (error) {
            console.error("Error starting the game:", error);
            await interaction.editReply({
              content:
                error instanceof Error &&
                error.message.startsWith("Game start blocked:")
                  ? error.message
                  : "Failed to start the game. Some Discord operations may have succeeded; check roles and channels before retrying.",
            });
          }
        }
        break;

      case "end":
        await this.endGame(interaction, guild, gameInstance);
        break;

      case "shutdown":
        await this.shutdownGame(interaction, guild, gameInstance);
        break;

      default:
        await interaction.reply("Invalid subcommand.");
    }
  }

  private async endGame(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    guild: Guild,
    gameInstance: GameInstance
  ) {
    const reply = (
      payload: string | { content: string; flags?: MessageFlags.Ephemeral }
    ) =>
      interaction.deferred || interaction.replied
        ? interaction.editReply(
            typeof payload === "string" ? payload : { content: payload.content }
          )
        : interaction.reply(payload);
    if (!gameInstance.announced) {
      await reply({
        content:
          "No game has been announced. Confirm an announcement before ending a game.",
      });
      return;
    }
    if (gameInstance.endWorkflowStatus === "running") {
      await reply("Game end is already in progress.");
      return;
    }
    const hasScenarioRuntime = gameInstance.scenarios.hasRuntime;
    const retryOrdinaryEnd =
      gameInstance.endWorkflowStatus === "failed" &&
      (!hasScenarioRuntime || !gameInstance.scenarios.runtimeShutdownBlock());
    if (gameInstance.endWorkflowStatus === "failed" && !retryOrdinaryEnd) {
      await reply(
        "Game end is incomplete. Resolve scenario cleanup first, then retry /game end."
      );
      return;
    }
    if (gameInstance.isFinished && !retryOrdinaryEnd) {
      await reply({
        content:
          "This game has already ended. Use `/game shutdown` to complete post-game cleanup.",
      });
      return;
    }
    if (gameInstance.isRestarting) {
      await reply({
        content: "A game shutdown is already in progress.",
      });
      return;
    }
    if (!gameInstance.hasFinalizedPlayableTeams()) {
      await reply({
        content:
          "The game cannot be ended until team picking is finalized with at least one player on both RED and BLUE.",
      });
      return;
    }
    if (gameInstance.getGameStartStatus() !== "started") {
      await reply({
        content:
          "This game has not started yet. Start the game before using `/game end`, or cancel the announcement if appropriate.",
      });
      return;
    }

    const token = gameInstance.getLifecycleToken();
    const startedAt = performance.now();
    const assertCurrent = () => {
      if (token !== gameInstance.getLifecycleToken())
        throw new Error("The game changed during the end workflow.");
    };
    gameInstance.endWorkflowStatus = "running";
    const finishOrdinaryEnd = async () => {
      assertCurrent();
      await movePlayersToTeamPickingAfterGameEnd(
        guild,
        startedAt,
        assertCurrent,
        token
      );
      assertCurrent();
      const movementEndedAt = performance.now();

      await captureTeamPlansFromChannels(guild, gameInstance, assertCurrent);
      assertCurrent();

      const config = ConfigManager.getConfig();
      const blueTeamRoleId = config.roles.blueTeamRole;
      const redTeamRoleId = config.roles.redTeamRole;

      if (Object.keys(gameInstance.mvpVotes.RED).length === 0) {
        await DiscordUtil.sendMessage("redTeamChat", {
          content: `The game has now ended, voting for the team MVP is now open! Use the ballot below or \`/mvp vote\`, <@&${redTeamRoleId}>.`,
          components: [mvpVotingRow(gameInstance)],
          allowedMentions: { parse: [], roles: [redTeamRoleId] },
        });
      }

      assertCurrent();
      if (Object.keys(gameInstance.mvpVotes.BLUE).length === 0) {
        await DiscordUtil.sendMessage("blueTeamChat", {
          content: `The game has now ended, voting for the team MVP is now open! Use the ballot below or \`/mvp vote\`, <@&${blueTeamRoleId}>.`,
          components: [mvpVotingRow(gameInstance)],
          allowedMentions: { parse: [], roles: [blueTeamRoleId] },
        });
      }

      assertCurrent();
      gameInstance.calculateMeanEloAndExpectedScore();
      console.info(
        `event=game.end game=${token} outcome=succeeded post_voice_ms=${Math.round(performance.now() - movementEndedAt)} duration_ms=${Math.round(performance.now() - startedAt)}`
      );
    };
    try {
      if (hasScenarioRuntime && !retryOrdinaryEnd) {
        if (!interaction.deferred) await interaction.deferReply();
        const end = async () => {
          assertCurrent();
          if (
            gameInstance.isFinished ||
            gameInstance.getGameStartStatus() !== "started"
          )
            throw new Error("That game has changed or already ended.");
          gameInstance.endTime ??= new Date();
          gameInstance.isFinished = true;
          // The scenario owns its delayed continuation and reconciliation gate.
          await gameInstance.scenarios.endRuntime(async () => {
            await finishOrdinaryEnd();
            // If initial scenario processing failed but an organiser later
            // stopped it and the continuation succeeded, allow reconciliation.
            if (
              token === gameInstance.getLifecycleToken() &&
              gameInstance.endWorkflowStatus === "failed"
            )
              gameInstance.endWorkflowStatus = "idle";
          });
        };
        if (TeamCommand.instance)
          await TeamCommand.instance.runRosterOperation(end);
        else await end();
      } else {
        gameInstance.endTime ??= new Date();
        gameInstance.isFinished = true;
        await reply(
          "Moving players back to team picking and starting MVP votes.."
        );
        await finishOrdinaryEnd();
      }
    } catch (error) {
      if (
        token === gameInstance.getLifecycleToken() &&
        gameInstance.isFinished
      ) {
        gameInstance.endWorkflowStatus = "failed";
      }
      console.error(
        `event=game.end game=${token} outcome=failed error_type=${error instanceof Error ? error.name : "unknown"}`
      );
      await reply({
        content:
          token !== gameInstance.getLifecycleToken()
            ? "That game has changed. No further end operations were submitted."
            : hasScenarioRuntime
              ? "Unable to finish the scenario end workflow. Inspect scenario status and retry /game end after reconciliation."
              : "Game end is incomplete. Inspect the failure and retry /game end before shutdown.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    } finally {
      if (
        token === gameInstance.getLifecycleToken() &&
        gameInstance.endWorkflowStatus === "running"
      )
        gameInstance.endWorkflowStatus = "idle";
    }
    if (
      hasScenarioRuntime &&
      !retryOrdinaryEnd &&
      token === gameInstance.getLifecycleToken()
    )
      await interaction.editReply(
        "Match ended. Check the game feed for scenario discussion or cleanup."
      );
  }

  private async shutdownGame(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    guild: Guild,
    gameInstance: GameInstance
  ) {
    const reply = (
      payload: string | { content: string; flags?: MessageFlags.Ephemeral }
    ) =>
      interaction.deferred || interaction.replied
        ? interaction.editReply(
            typeof payload === "string" ? payload : { content: payload.content }
          )
        : interaction.reply(payload);
    if (gameInstance.endWorkflowStatus !== "idle") {
      await reply(
        gameInstance.endWorkflowStatus === "running"
          ? "Game end is still in progress. Wait for it to complete before shutdown."
          : "Game end is incomplete. An organiser must inspect the failed workflow before shutdown."
      );
      return;
    }
    if (!gameInstance.gameWinner) {
      await reply({
        content: "Please set a winner via /winner before ending the game.",
      });
      return;
    }
    if (!gameInstance.isFinished) {
      await reply({
        content:
          "The game should be finished first in order to wait for mvp votes, /game end",
      });
      return;
    }
    if (gameInstance.isRestarting) {
      await reply({
        content: "A game shutdown is already in progress!",
      });
      return;
    }
    const runtimeBlock = gameInstance.scenarios.runtimeShutdownBlock();
    if (runtimeBlock) {
      await reply({
        content: runtimeBlock,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const shutdownToken = gameInstance.getLifecycleToken();
    const shutdownMatchId = gameInstance.gameId ?? shutdownToken;
    const interactive = interaction.isButton?.() === true;
    gameInstance.isRestarting = true;
    try {
      await reply(
        interactive
          ? "Game ended! Finalising the match. If this response disappears, reopen /registered to check the current game before retrying."
          : gameInstance.noElo ||
              gameInstance.organiserNoElo ||
              gameInstance.isRelaxedSeason
            ? "Game ended! No Elo changes this game."
            : "Game ended! Calculating Elo and cleaning up channels."
      );
    } catch (error) {
      // No cleanup was submitted; an acknowledgement failure is retryable.
      if (gameInstance.getLifecycleToken() === shutdownToken)
        gameInstance.isRestarting = false;
      throw error;
    }
    try {
      // Keep persistence and cleanup isolated from late roster changes.
      // Queued commands can verify the game lifecycle after cleanup completes.
      const shutdown = async () => {
        if (gameInstance.getLifecycleToken() !== shutdownToken) {
          console.warn(
            `event=match.cleanup game=${shutdownMatchId} outcome=skipped reason=lifecycle_changed`
          );
          return;
        }
        await cleanUpAfterGame(
          guild,
          interactive
            ? async () => {
                const content =
                  "Match saved and cleanup complete. Use /registered to check the current game. Do not repeat this finalisation.";
                try {
                  await interaction.editReply({ content, components: [] });
                } catch {
                  await interaction.followUp({
                    content,
                    flags: MessageFlags.Ephemeral,
                    allowedMentions: { parse: [] },
                  });
                }
              }
            : undefined
        );
      };
      if (TeamCommand.instance) {
        await TeamCommand.instance.runRosterOperation(shutdown);
      } else {
        await shutdown();
      }
    } catch (error) {
      console.error(
        `event=match.cleanup game=${shutdownMatchId} outcome=failed stage=save-or-cleanup error_type=${error instanceof Error ? error.name : "unknown"}`
      );
      // Block new announcements in this process as well as on restart
      // (where persisted PENDING cleanup is discovered at startup).
      MatchRecoveryGate.block(
        `Match ${shutdownMatchId} shutdown is unresolved`
      );
      await interaction.editReply({
        content: `⚠️ Shutdown incomplete for match ${shutdownMatchId}. Do not restart or start another game automatically. An organiser must inspect persistence and Discord cleanup before recovery.`,
      });
    }
  }

  private async startGameWithRosterLock(
    guild: Guild,
    client: Client,
    game: GameInstance,
    buttonId?: string,
    buttonActorId?: string
  ): Promise<
    | "acquired"
    | "inProgress"
    | "alreadyStarted"
    | ReturnType<typeof createSmallTeamStartPrompt>
  > {
    const attemptStart = async () => {
      if (buttonActorId) {
        const member = await fetchGuildMember(guild, buttonActorId);
        if (!PermissionsUtil.hasRole(member ?? undefined, "organiserRole"))
          throw new Error(
            "Game start blocked: Only an organiser can start the game."
          );
      }
      const normalId = `${GAME_START_BUTTON_ID}:${game.getLifecycleToken()}`;
      if (
        buttonId &&
        buttonId !== normalId &&
        !buttonId.startsWith(`${normalId}:small:`)
      )
        throw new Error(
          "Game start blocked: That start-game button belongs to an old game."
        );
      // Validate under the same lock as team confirmation and registration.
      if (game.getGameStartStatus() === "idle") {
        if (!game.announced)
          throw new Error("Game start blocked: No game has been announced.");
        if (TeamCommand.instance?.isTeamPickingSessionActive())
          throw new Error(
            "Game start blocked: Complete or cancel the active team-picking session first."
          );
        if (!game.hasFinalizedPlayableTeams())
          throw new Error(
            "Game start blocked: Finalise teams with at least one player on both RED and BLUE. For manually assembled teams, use /fix-game finalise."
          );
        if (hasSmallTeam(game) && buttonId !== smallTeamStartId(game))
          return createSmallTeamStartPrompt(game);
        if (!hasSmallTeam(game) && buttonId?.startsWith(`${normalId}:small:`))
          return createGameStartPrompt(
            "Team sizes have changed. Review the current teams before starting."
          );
      }
      game.scenarios.prepareRuntime(guild);
      const scenarioBlock = game.scenarios.startBlock();
      if (scenarioBlock)
        throw new Error(`Game start blocked: ${scenarioBlock}`);
      if (game.organiserNoElo && game.isDoubleElo)
        throw new Error(
          "Game start blocked: No Elo conflicts with Double Elo. Correct the announcement settings."
        );
      const attempt = game.tryBeginGameStart();
      const token = game.getLifecycleToken();
      if (attempt !== "acquired") {
        console.info(
          `event=game.start game=${token} outcome=skipped reason=${attempt}`
        );
        return attempt;
      }
      const startedAt = Date.now();
      console.info(`event=game.start game=${token} outcome=started`);
      try {
        if (game.scenarios.hasRuntime)
          await game.scenarios.beforeRuntimeStart();
        await this.runGameStartWorkflow(guild, client, game);
        if (game.getLifecycleToken() !== token) {
          throw new Error("The game changed during the start workflow.");
        }
        game.completeGameStart();
        game.liveStartedAt = new Date();
        if (game.scenarios.hasRuntime) await game.scenarios.runtimeStarted();
        console.info(
          `event=game.start game=${token} outcome=succeeded duration_ms=${Date.now() - startedAt}`
        );
        return "acquired" as const;
      } catch (error) {
        if (
          game.getLifecycleToken() === token &&
          game.getGameStartStatus() !== "started"
        ) {
          try {
            if (game.scenarios.hasRuntime)
              await game.scenarios.runtimeStartFailed();
          } finally {
            game.releaseGameStart();
          }
        }
        console.error(
          `event=game.start game=${token} outcome=failed duration_ms=${Date.now() - startedAt} error_type=${error instanceof Error ? error.name : "unknown"}`
        );
        throw error;
      }
    };
    return TeamCommand.instance
      ? TeamCommand.instance.runRosterOperation(attemptStart)
      : attemptStart();
  }

  private async runGameStartWorkflow(
    guild: Guild,
    client: Client,
    gameInstance: GameInstance
  ): Promise<void> {
    gameInstance.refreshNoElo();
    const activePlayerCount = gameInstance.getActivePlayerCount();

    const memberFetchStarted = Date.now();
    const memberCache = await buildMemberCache(
      guild,
      [
        ...gameInstance.getPlayersOfTeam("RED"),
        ...gameInstance.getPlayersOfTeam("BLUE"),
      ].map((player) => player.discordSnowflake)
    );

    console.info(
      `event=game.members.validate game=${gameInstance.getLifecycleToken()} duration_ms=${Date.now() - memberFetchStarted} players=${memberCache.size}`
    );
    const voiceStart = Date.now();
    const voice = await assignTeamVCAfterPicking(guild, memberCache);
    console.info(
      `event=game.voice.assign game=${gameInstance.getLifecycleToken()} outcome=succeeded duration_ms=${Date.now() - voiceStart} players=${activePlayerCount} moved=${voice.moved} skipped=${voice.skipped}`
    );
    const rolesStart = Date.now();
    const roles = await assignTeamRolesAfterPicking(guild, memberCache);
    console.info(
      `event=game.roles.assign game=${gameInstance.getLifecycleToken()} outcome=succeeded duration_ms=${Date.now() - rolesStart} players=${activePlayerCount} changed=${roles.changed} avoided=${roles.avoided}`
    );

    if (gameInstance.noElo) {
      const noEloMessage = gameInstance.isRelaxedSeason
        ? "This is a **Relaxed season game - no Elo**."
        : gameInstance.organiserNoElo
          ? "This is a **No Elo game**."
          : `⚠️ Not enough players for Elo this game (${activePlayerCount}/${GameInstance.MIN_ELO_PLAYER_COUNT}).`;
      await DiscordUtil.sendMessage("gameFeed", noEloMessage);
      await DiscordUtil.sendMessage("redTeamChat", noEloMessage);
      await DiscordUtil.sendMessage("blueTeamChat", noEloMessage);
    }

    await DiscordUtil.sendMessage(
      "redTeamChat",
      `🔴 Welcome to the Red Team! Plan your strategy and get ready to join the event server.`
    );

    await DiscordUtil.sendMessage(
      "blueTeamChat",
      `🔵 Welcome to the Blue Team! Plan your strategy and get ready to join the event server.`
    );

    await checkMissingPlayersInVC(guild, "RED", async (msg) => {
      await DiscordUtil.sendMessage("redTeamChat", `${msg}`);
    });
    await checkMissingPlayersInVC(guild, "BLUE", async (msg) => {
      await DiscordUtil.sendMessage("blueTeamChat", `${msg}`);
    });

    const redNamesFormatted = await formatTeamIGNs(gameInstance, "RED", false);
    const blueNamesFormatted = await formatTeamIGNs(
      gameInstance,
      "BLUE",
      false
    );
    await DiscordUtil.sendMessage(
      "redTeamChat",
      `**Mid Blocks Plan**\n\`\`\`\n${redNamesFormatted}\n\`\`\`\n**Game Plan**\n\`\`\`\n${redNamesFormatted}\n\`\`\``
    );
    await DiscordUtil.sendMessage(
      "blueTeamChat",
      `**Mid Blocks Plan**\n\`\`\`\n${blueNamesFormatted}\n\`\`\`\n**Game Plan**\n\`\`\`\n${blueNamesFormatted}\n\`\`\``
    );

    await CurrentGameManager.sendClassBanReminders(gameInstance);

    if (gameInstance.pickOtherTeamsSupportRoles) {
      await DiscordUtil.sendMessage(
        "redTeamChat",
        "Team captain - please list out the support roles for the other team:\n```\nBunker:\nFarmer:\nGold Miner:\n```"
      );

      await DiscordUtil.sendMessage(
        "blueTeamChat",
        "Team captain - please list out the support roles for the other team:\n```\nBunker:\nFarmer:\nGold Miner:\n```"
      );
    }

    // After team picking is finished and just before start, DM captains plan template
    const redCaptain = gameInstance.getCaptainOfTeam("RED");
    const blueCaptain = gameInstance.getCaptainOfTeam("BLUE");
    if (!client || !client.users) {
      console.warn(
        "[CaptainPlanDM] Interaction client missing; skipping captain plan DMs."
      );
      return;
    }
    if (redCaptain) {
      await this.captainPlanDMManager.startForCaptain({
        client,
        captainId: redCaptain.discordSnowflake,
        team: "RED",
        teamList: await formatTeamIGNs(gameInstance, "RED", false),
        members: gameInstance.getPlayersOfTeam("RED").map((p) => ({
          id: p.discordSnowflake,
          ign: p.ignUsed ?? p.latestIGN ?? "Unknown",
        })),
      });
    }
    if (blueCaptain) {
      await this.captainPlanDMManager.startForCaptain({
        client,
        captainId: blueCaptain.discordSnowflake,
        team: "BLUE",
        teamList: await formatTeamIGNs(gameInstance, "BLUE", false),
        members: gameInstance.getPlayersOfTeam("BLUE").map((p) => ({
          id: p.discordSnowflake,
          ign: p.ignUsed ?? p.latestIGN ?? "Unknown",
        })),
      });
    }
  }

  async handleDM(message: Message): Promise<boolean> {
    return this.captainPlanDMManager.handleDM(message);
  }

  async handleButtonPress(interaction: ButtonInteraction) {
    if (interaction.customId.startsWith(GAME_RESULT_NAMESPACE)) {
      await this.handleResultButton(interaction);
      return;
    }
    if (
      interaction.customId === GUIDE_OPEN_ID ||
      interaction.customId.startsWith(`${GUIDE_OPEN_ID}:`)
    ) {
      await handleScenarioGuideButton(interaction);
      return;
    }
    if (
      interaction.customId === GAME_START_BUTTON_ID ||
      interaction.customId.startsWith(`${GAME_START_BUTTON_ID}:`)
    ) {
      await this.handleStartButton(interaction);
      return;
    }
    // Confirmations and roster changes must agree on which plan and recipients
    // are current. Acknowledge the button before waiting for the roster lock.
    if (
      interaction.customId.startsWith("plan-confirm") &&
      TeamCommand.instance
    ) {
      const token = GameInstance.getInstance().getLifecycleToken();
      await interaction.deferUpdate().catch(() => {});
      await TeamCommand.instance.runRosterOperation(async () => {
        if (GameInstance.getInstance().getLifecycleToken() === token) {
          await this.captainPlanDMManager.handleButtonPress(interaction);
        }
      });
      return;
    }
    await this.captainPlanDMManager.handleButtonPress(interaction);
  }

  private async handleResultButton(interaction: ButtonInteraction) {
    const game = GameInstance.getInstance();
    const token = game.getLifecycleToken();
    const guild = interaction.guild;
    const action = interaction.customId;
    const isEnd = action === GAME_END_ROUTE + token;
    const isFinalise = action === GAME_FINALISE_ROUTE + token;
    const confirmation = action.startsWith(GAME_FINALISE_CONFIRM_ROUTE)
      ? consumeFinalisation(interaction)
      : undefined;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (
      !guild ||
      guild.id !== Channels.gameFeed?.guild?.id ||
      (!isEnd && !isFinalise && confirmation?.lifecycle !== token)
    ) {
      await interaction.editReply(
        "This game action has expired. Open the current game panel."
      );
      return;
    }
    const member = await fetchGuildMember(guild, interaction.user.id).catch(
      () => null
    );
    if (
      !member ||
      !PermissionsUtil.hasRole(member, "organiserRole") ||
      game.getLifecycleToken() !== token ||
      !game.announced ||
      game.isRestarting
    ) {
      await interaction.editReply(
        "The game changed or you no longer have permission."
      );
      return;
    }
    if (isEnd) {
      await this.endGame(interaction, guild, game);
      return;
    }
    if (isFinalise) {
      const row = gameResultRow(game);
      if (!row || !game.isFinished || !game.gameWinner) {
        await interaction.editReply(
          "This match is not ready for finalisation."
        );
        return;
      }
      await interaction.editReply(finalisationPrompt(interaction, game));
      return;
    }
    if (confirmation?.winner !== game.gameWinner) {
      await interaction.editReply(
        "The winner changed. Review finalisation again."
      );
      return;
    }
    await this.shutdownGame(interaction, guild, game);
  }

  private getStartRejectionMessage(
    attempt: "inProgress" | "alreadyStarted"
  ): string {
    return attempt === "inProgress"
      ? "The game start is already in progress."
      : "This game has already been started.";
  }

  private async handleStartButton(
    interaction: ButtonInteraction
  ): Promise<void> {
    const expectedId = `${GAME_START_BUTTON_ID}:${GameInstance.getInstance().getLifecycleToken()}`;
    if (
      interaction.customId !== expectedId &&
      !interaction.customId.startsWith(`${expectedId}:small:`)
    ) {
      await interaction.reply({
        content:
          "This start-game button belongs to an old or unverified game. Use the current prompt or /game start.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const member = interaction.guild?.members.cache.get(interaction.user.id);
    if (
      !interaction.guild ||
      (Channels.gameFeed?.guild &&
        interaction.guild.id !== Channels.gameFeed.guild.id) ||
      !PermissionsUtil.hasRole(member, "organiserRole")
    ) {
      await interaction.reply({
        content: "Only an organiser can start the game.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const gameInstance = GameInstance.getInstance();
    const token = gameInstance.getLifecycleToken();
    await interaction.update({
      content: "Starting game…",
      components: [],
    });
    try {
      const attempt = await this.startGameWithRosterLock(
        interaction.guild,
        interaction.client,
        gameInstance,
        interaction.customId,
        interaction.user.id
      );
      await interaction.editReply(
        typeof attempt !== "string"
          ? attempt
          : {
              content:
                attempt === "acquired"
                  ? "Game will begin soon! Roles assigned and players moved to VCs."
                  : this.getStartRejectionMessage(attempt),
              components: [],
            }
      );
    } catch (error) {
      console.error("Error starting the game:", error);
      if (gameInstance.getLifecycleToken() !== token) {
        await interaction.editReply({
          content: "That game is no longer active. Open the current game feed.",
          components: [],
        });
        return;
      }
      await interaction.editReply(
        createGameStartPrompt(
          error instanceof Error &&
            error.message.startsWith("Game start blocked:")
            ? error.message
            : "Failed to start the game. Some Discord operations may have succeeded; check roles and channels before retrying."
        )
      );
    }
  }
}

async function captureTeamPlansFromChannels(
  guild: Guild,
  gameInstance: GameInstance,
  assertCurrent: () => void
): Promise<void> {
  const config = ConfigManager.getConfig();
  const redChannel = guild.channels.cache.get(config.channels.redTeamChat) as
    | TextChannel
    | undefined;
  const blueChannel = guild.channels.cache.get(config.channels.blueTeamChat) as
    | TextChannel
    | undefined;

  const [redPlan, bluePlan] = await Promise.all([
    extractLatestPlanFromChannel(redChannel),
    extractLatestPlanFromChannel(blueChannel),
  ]);

  assertCurrent();
  const mergedRed = mergePlans(gameInstance.redTeamPlan, redPlan);
  if (mergedRed) gameInstance.redTeamPlan = mergedRed;
  const mergedBlue = mergePlans(gameInstance.blueTeamPlan, bluePlan);
  if (mergedBlue) gameInstance.blueTeamPlan = mergedBlue;
}

async function extractLatestPlanFromChannel(
  channel?: TextChannel
): Promise<TeamPlanRecord | null> {
  if (!channel?.messages?.fetch) return null;
  const fetched = await channel.messages
    .fetch({ limit: 100 })
    .catch(() => null);
  if (!fetched) return null;

  const messages = Array.from(fetched.values()).sort(
    (a, b) => (b.createdTimestamp ?? 0) - (a.createdTimestamp ?? 0)
  );

  let midBlocks: string | null = null;
  let gamePlan: string | null = null;
  let raw: string | null = null;
  let capturedAt: Date | null = null;

  for (const message of messages) {
    if (message.author?.bot) continue;
    const parsed = parsePlanText(message.content ?? "");
    if (parsed.confidence === "none") continue;

    if (!midBlocks && parsed.midBlocks) midBlocks = parsed.midBlocks;
    if (!gamePlan && parsed.gamePlan) gamePlan = parsed.gamePlan;
    if (!raw) raw = parsed.raw ?? message.content ?? null;
    if (!capturedAt) capturedAt = message.createdAt ?? new Date();

    if (midBlocks && gamePlan) break;
  }

  if (!midBlocks && !gamePlan && !raw) return null;
  return {
    midBlocks,
    gamePlan,
    raw: midBlocks && gamePlan ? null : raw,
    source: "CHANNEL",
    capturedAt: capturedAt ?? new Date(),
  };
}

function mergePlans(
  dmPlan: TeamPlanRecord | undefined,
  channelPlan: TeamPlanRecord | null
): TeamPlanRecord | null {
  if (!dmPlan && !channelPlan) return null;
  if (dmPlan && channelPlan) {
    const channelIsNewer =
      channelPlan.capturedAt.getTime() > dmPlan.capturedAt.getTime();
    if (!channelIsNewer) {
      return {
        ...dmPlan,
        source: (dmPlan.source === "MIXED" ? "MIXED" : "DM") as TeamPlanSource,
        capturedAt: dmPlan.capturedAt,
      };
    }
  }
  if (channelPlan && channelPlan.midBlocks && channelPlan.gamePlan) {
    return channelPlan;
  }
  if (channelPlan && (channelPlan.midBlocks || channelPlan.gamePlan)) {
    const merged: TeamPlanRecord = {
      midBlocks: channelPlan.midBlocks ?? dmPlan?.midBlocks ?? null,
      gamePlan: channelPlan.gamePlan ?? dmPlan?.gamePlan ?? null,
      raw: channelPlan.raw ?? dmPlan?.raw ?? null,
      source: (dmPlan ? "MIXED" : "CHANNEL") as TeamPlanSource,
      capturedAt: new Date(),
    };
    return merged;
  }
  if (dmPlan) {
    return {
      ...dmPlan,
      source: (dmPlan.source === "MIXED" ? "MIXED" : "DM") as TeamPlanSource,
      capturedAt: new Date(),
    };
  }
  return channelPlan;
}

export async function assignTeamVCAfterPicking(
  guild: Guild,
  memberCache?: Map<string, GuildMember>
) {
  const config = ConfigManager.getConfig();
  const gameInstance = GameInstance.getInstance();
  const cache = memberCache ?? new Map<string, GuildMember>();
  const totals = { moved: 0, skipped: 0 };

  // One contiguous team at a time. The member PATCH bucket is shared;
  // avoid queuing the other team or sleeping between successful requests.
  for (const team of ["RED", "BLUE"] as const) {
    const started = performance.now();
    const vcId =
      team === "RED" ? config.channels.redTeamVC : config.channels.blueTeamVC;
    const roleId =
      team === "RED" ? config.roles.redTeamRole : config.roles.blueTeamRole;
    const counts = { moved: 0, skipped: 0, failed: 0 };
    let first: number | undefined;
    let last: number | undefined;
    let maxGap = 0;
    const errors: unknown[] = [];
    for (const player of gameInstance.getPlayersOfTeam(team)) {
      try {
        const member = await getCachedMember(
          guild,
          cache,
          player.discordSnowflake
        );
        if (!member)
          throw new Error(
            `Cannot move departed player ${player.discordSnowflake}`
          );
        // moveToVC checks the live voice state immediately before submitting.
        const result = await DiscordUtil.moveToVC(
          guild,
          vcId,
          roleId,
          player.discordSnowflake,
          member
        );
        if (result === "moved") {
          const now = performance.now();
          first ??= now;
          if (last !== undefined) maxGap = Math.max(maxGap, now - last);
          last = now;
          counts.moved++;
        } else counts.skipped++;
      } catch (error) {
        counts.failed++;
        errors.push(error);
      }
    }
    const ms = (value: number | undefined) =>
      value === undefined ? "none" : Math.round(value);
    console.info(
      `event=game.start.voice.group game=${gameInstance.getLifecycleToken()} team=${team} moved=${counts.moved} skipped=${counts.skipped} failed=${counts.failed} first_move_ms=${ms(first === undefined ? undefined : first - started)} span_ms=${ms(first === undefined || last === undefined ? undefined : last - first)} max_gap_ms=${ms(maxGap)} duration_ms=${ms(performance.now() - started)}`
    );
    totals.moved += counts.moved;
    totals.skipped += counts.skipped;
    if (errors.length) {
      console.error(
        `[game-start] voice changes partially applied team=${team} lifecycle=${gameInstance.getLifecycleToken()}`,
        errors
      );
      throw new Error(
        `Game start voice assignment incomplete team=${team} failed=${errors.length}; inspect Discord before retry`
      );
    }
  }
  console.log("Finished assigning players to team voice channels.");
  return totals;
}

export async function assignTeamRolesAfterPicking(
  guild: Guild,
  memberCache?: Map<string, GuildMember>
) {
  const config = ConfigManager.getConfig();
  const gameInstance = GameInstance.getInstance();
  const cache = memberCache ?? new Map<string, GuildMember>();
  const counts = { changed: 0, avoided: 0 };
  for (const team of ["RED", "BLUE"] as const) {
    const players = gameInstance.getPlayersOfTeam(team);
    const correctRole =
      team === "RED" ? config.roles.redTeamRole : config.roles.blueTeamRole;
    const wrongRole =
      team === "RED" ? config.roles.blueTeamRole : config.roles.redTeamRole;
    for (let i = 0; i < players.length; i += 5) {
      const results = await Promise.allSettled(
        players.slice(i, i + 5).map(async (player) => {
          const member = await getCachedMember(
            guild,
            cache,
            player.discordSnowflake
          );
          if (!member)
            throw new Error(
              `Cannot assign game role to departed member ${player.discordSnowflake}`
            );
          await syncTeamRole(member, correctRole, wrongRole, counts);
        })
      );
      const failure = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected"
      );
      if (failure) throw failure.reason;
    }
  }
  console.log("Roles assigned successfully for both teams.");
  return counts;
}

export async function movePlayersToTeamPickingAfterGameEnd(
  guild: Guild,
  workflowStartedAt = performance.now(),
  assertCurrent = () => {},
  gameToken = "untracked"
) {
  const config = ConfigManager.getConfig();
  const destination = config.channels.teamPickingVC;
  const startedAt = performance.now();
  const attempted = new Set<string>();
  const totals = { eligible: 0, moved: 0, skipped: 0, failed: 0 };
  let firstMove: number | undefined;
  let missingSources = 0;
  const ms = (value: number | undefined) =>
    value === undefined ? "none" : Math.round(value);

  // The installed REST manager serializes requests in the shared member PATCH
  // bucket. Submit each move immediately after the previous acknowledgement,
  // without application pacing, to recheck voice state as late as possible.
  // A request can still wait inside REST after this check.
  for (const team of ["BLUE", "RED"] as const) {
    assertCurrent();
    const source =
      team === "BLUE" ? config.channels.blueTeamVC : config.channels.redTeamVC;
    const channel = guild.channels.cache.get(source);
    const groupStartedAt = performance.now();
    const counts = { eligible: 0, moved: 0, skipped: 0, failed: 0 };
    let first: number | undefined;
    let last: number | undefined;
    let maxGap = 0;
    const available = channel?.isVoiceBased() === true;
    if (!available) missingSources++;
    if (channel?.isVoiceBased()) {
      const members = Array.from(channel.members.values());
      counts.eligible = members.length;
      for (const member of members) {
        assertCurrent();
        if (
          source === destination ||
          attempted.has(member.id) ||
          member.voice.channelId !== source
        ) {
          counts.skipped++;
          continue;
        }
        attempted.add(member.id);
        try {
          await member.voice.setChannel(destination);
          const now = performance.now();
          firstMove ??= now;
          first ??= now;
          if (last !== undefined) maxGap = Math.max(maxGap, now - last);
          last = now;
          counts.moved++;
        } catch (error) {
          counts.failed++;
          console.warn(
            `event=game.end.voice.move game=${gameToken} outcome=failed team=${team} member=${member.id} error_code=${discordErrorCode(error) ?? "unknown"}`
          );
        }
      }
    }
    for (const key of Object.keys(counts) as (keyof typeof counts)[])
      totals[key] += counts[key];
    console.info(
      `event=game.end.voice.group game=${gameToken} team=${team} available=${available} eligible=${counts.eligible} moved=${counts.moved} skipped=${counts.skipped} failed=${counts.failed} first_move_ms=${ms(first === undefined ? undefined : first - groupStartedAt)} span_ms=${ms(first === undefined || last === undefined ? undefined : last - first)} max_gap_ms=${ms(maxGap)} duration_ms=${ms(performance.now() - groupStartedAt)}`
    );
  }
  console.info(
    `event=game.end.voice game=${gameToken} outcome=${totals.failed || missingSources ? "partial" : "succeeded"} missing_sources=${missingSources} eligible=${totals.eligible} moved=${totals.moved} skipped=${totals.skipped} failed=${totals.failed} first_move_ms=${ms(firstMove === undefined ? undefined : firstMove - workflowStartedAt)} duration_ms=${ms(performance.now() - startedAt)}`
  );
}

async function buildMemberCache(
  guild: Guild,
  memberIds: string[]
): Promise<Map<string, GuildMember>> {
  const cache = new Map<string, GuildMember>();
  const uniqueIds = Array.from(new Set(memberIds));
  if (uniqueIds.length === 0) {
    return cache;
  }

  // Fresh Gateway membership, with forced REST fallback for missing results.
  // Wait for all verification to settle before releasing the roster lock.
  const results = await fetchGuildMembers(guild, uniqueIds);
  for (const id of uniqueIds) {
    const result = results.get(id);
    if (!result) throw new Error(`Cannot verify game member ${id}`);
    if (result.status === "rejected") throw result.reason;
    if (!result.value)
      throw new Error(`Cannot start game: member ${id} left the server.`);
    cache.set(id, result.value);
  }

  return cache;
}

async function getCachedMember(
  guild: Guild,
  cache: Map<string, GuildMember>,
  id: string
): Promise<GuildMember | null> {
  const cached = cache.get(id) ?? guild.members.cache.get(id);
  if (cached) {
    cache.set(id, cached);
    return cached;
  }

  const member = await fetchGuildMember(guild, id);
  if (member) cache.set(id, member);
  return member;
}
