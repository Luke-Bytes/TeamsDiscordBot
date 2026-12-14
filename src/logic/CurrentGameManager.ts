import { GameInstance } from "../database/GameInstance";
import { DiscordUtil } from "../util/DiscordUtil";
import { ConfigManager } from "../ConfigManager";
import { Team } from "@prisma/client";
import { Guild, EmbedBuilder } from "discord.js";
import { gameFeed } from "../logic/gameFeed/GameFeed";
import { escapeIgn, escapeText, prettifyName } from "../util/Utils";
import TeamCommand from "../commands/TeamCommand";
import { AutoCaptainSelector } from "./AutoCaptainSelector";
import { Scheduler } from "../util/SchedulerUtil";
import CaptainPlanDMManager from "./CaptainPlanDMManager";
import { GameRecoveryCoordinator } from "./ActiveGameRecovery";
import { normalPickingCleanupChannels } from "./EventPickingOwnership";
import { captainBanRow } from "../commands/CaptainClassBanControls";

export class CurrentGameManager {
  private static currentGame?: GameInstance;
  static classBanWarningTimeout?: NodeJS.Timeout;
  static classBanFinalWarningTimeout?: NodeJS.Timeout;
  static classBanDeadlineTimeout?: NodeJS.Timeout;
  static captainReminderTimeout?: NodeJS.Timeout;
  static captainEnforceTimeout?: NodeJS.Timeout;
  static draftAutoStartTimeout?: NodeJS.Timeout;
  private static attendanceDeadline?: { token: string; at: number };
  private static lastAttendanceRun?: { token: string; at: number };
  public static getCurrentGame() {
    if (!this.currentGame) {
      this.currentGame = GameInstance.getInstance();
    }
    return this.currentGame;
  }

  public static async resetCurrentGame(): Promise<void> {
    // Cancel any ongoing votes/polls
    const game = this.getCurrentGame();
    Scheduler.cancel("mapVote");
    Scheduler.cancel("minerushVote");
    try {
      await game.mapVoteManager?.cancelVote();
    } catch (e) {
      console.warn("Failed to cancel map vote during reset:", e);
    }
    try {
      await game.minerushVoteManager?.cancelVote();
    } catch (e) {
      console.warn("Failed to cancel minerush vote during reset:", e);
    }

    // Clear any scheduled timers
    this.clearClassBanTimers();
    this.clearCaptainTimers();
    // Stop game feed updaters
    try {
      gameFeed.removeAllFeedMessages();
    } catch (e) {
      void e; // intentionally ignore cleanup errors
    }

    // Reset any active team picking session
    try {
      await TeamCommand.instance?.resetTeamPickingSession();
    } catch (e) {
      void e;
    }

    // Reset any captain plan DM sessions
    try {
      CaptainPlanDMManager.resetAllInstances();
    } catch (e) {
      void e;
    }

    // Clear private scenario choices and release match-bound interactions.
    await game.scenarios.cancel();

    // Finally, reset the in-memory game state
    game.reset();
  }

  public static async cancelCurrentGame(
    guild: Guild,
    token = this.getCurrentGame().getLifecycleToken(),
    automatic = false,
    expectedDeadline?: number
  ): Promise<boolean> {
    const cancel = async () => {
      const game = this.getCurrentGame();
      if (
        game.getLifecycleToken() !== token ||
        game.isFinished ||
        game.getGameStartStatus() !== "idle" ||
        game.isRestarting ||
        (automatic &&
          (!game.announced ||
            !game.shouldAutoCancelForLowRegistration() ||
            (expectedDeadline !== undefined &&
              game.startTime?.getTime() !== expectedDeadline + 15 * 60_000)))
      )
        return false;
      const registered = game.getRegisteredPlayerCount();
      await this.cancelCurrentGameLocked(guild);
      if (automatic) {
        const notice = `⚠️ The announced game has been automatically cancelled because only ${registered} players were registered at the automatic start time. A minimum of ${GameInstance.MIN_AUTO_START_REGISTERED_COUNT} registered players is required 15 minutes before the announced start time.`;
        await DiscordUtil.sendMessage("gameFeed", notice);
        await DiscordUtil.sendMessage("registration", notice);
      }
      return true;
    };
    return TeamCommand.instance
      ? TeamCommand.instance.runRosterOperation(cancel)
      : cancel();
  }

  private static async cancelCurrentGameLocked(guild: Guild) {
    const config = ConfigManager.getConfig();
    const game = this.getCurrentGame();
    try {
      await game.mapVoteManager?.cancelVote();
    } catch {
      // ignore vote cleanup failures
    }
    try {
      await game.minerushVoteManager?.cancelVote();
    } catch {
      // ignore vote cleanup failures
    }
    this.clearClassBanTimers();
    this.clearCaptainTimers();
    const chatChannelIds = [config.channels.gameFeed];
    gameFeed.removeAllFeedMessages();
    try {
      await DiscordUtil.cleanUpAllChannelMessages(
        guild,
        await normalPickingCleanupChannels(
          guild.id,
          chatChannelIds,
          config.channels.teamPickingChat
        )
      );
    } catch (error) {
      console.error("Failed to clean up messages:", error);
    }
    for (const message of [
      game.announcementPingMessage,
      game.announcementMessage,
      game.announcementPreviewMessage,
    ]) {
      if (typeof message?.delete === "function") {
        await message
          .delete()
          .catch((error) =>
            console.warn(
              "Failed to delete cancelled announcement message:",
              error
            )
          );
      }
    }
    game.announcementPingMessage = undefined;
    game.announcementMessage = undefined;
    game.announcementPreviewMessage = undefined;
    await this.resetCurrentGame();
  }

  public static scheduleClassBanTimers(): void {
    const game = this.getCurrentGame();
    // Clear existing timers even if an announcement edit disables bans.
    this.clearClassBanTimers();
    if (!game.startTime) return;
    const token = game.getLifecycleToken();
    if (typeof game.getClassBanLimit !== "function") return;
    if (game.getClassBanLimit() <= 0) return;

    const deadline = game.startTime.getTime();
    const now = Date.now();

    const scheduleWarning = (seconds: 60 | 30): NodeJS.Timeout | undefined => {
      const delay = deadline - seconds * 1000 - now;
      if (delay <= 0) return;
      const sendClassBanWarning = async () => {
        const done = GameRecoveryCoordinator.enterOperation();
        if (!done) {
          GameRecoveryCoordinator.deferUntilCaptureAborts(() => {
            void sendClassBanWarning();
          });
          return;
        }
        try {
          if (
            game.getLifecycleToken() !== token ||
            game.startTime?.getTime() !== deadline
          )
            return;
          await this.sendClassBanReminders(
            game,
            seconds === 60 ? "60s" : "30s"
          );
        } catch (e) {
          console.error("Error sending class ban reminders:", e);
        } finally {
          done();
        }
      };
      return setTimeout(sendClassBanWarning, delay);
    };
    this.classBanWarningTimeout = scheduleWarning(60);
    this.classBanFinalWarningTimeout = scheduleWarning(30);

    if (game.startTime.getTime() > now) {
      const enforceClassBan = async () => {
        const done = GameRecoveryCoordinator.enterOperation();
        if (!done) {
          GameRecoveryCoordinator.deferUntilCaptureAborts(() => {
            void enforceClassBan();
          });
          return;
        }
        try {
          if (game.getLifecycleToken() !== token) return;
          await CurrentGameManager.enforceClassBanDeadline(token);
        } catch (e) {
          console.error("Error enforcing class ban deadline:", e);
        } finally {
          done();
        }
      };
      this.classBanDeadlineTimeout = setTimeout(
        enforceClassBan,
        game.startTime.getTime() - now
      );
    }
  }

  public static async sendClassBanReminders(
    game: GameInstance,
    phase: "planning" | "draft" | "60s" | "30s" = "planning"
  ): Promise<void> {
    const token = game.getLifecycleToken();
    for (const team of [Team.RED, Team.BLUE] as const) {
      if (
        game.getLifecycleToken() !== token ||
        !game.announced ||
        game.isFinished ||
        game.areClassBansAnnounced() ||
        game.getClassBanLimit() <= 0 ||
        game.getTotalCaptainBans() >= game.getClassBanLimit() ||
        (game.startTime && Date.now() >= game.startTime.getTime())
      ) {
        return;
      }
      const captain = game.getCaptainOfTeam(team);
      if (!captain) continue;
      const id = captain.discordSnowflake;
      if (game.isCaptainBanLocked(id) || game.hasCaptainReachedBanLimit(id)) {
        continue;
      }
      const remaining =
        game.getPerCaptainBanLimit() - game.getCaptainBanCount(id);
      const action =
        remaining === 1
          ? "your class ban"
          : `your ${remaining} remaining class bans`;
      const prompt =
        phase === "draft"
          ? `🚫 **Class bans are open!** <@${id}>, use \`/class ban <class>\` to choose ${action} during team picking. Don't leave it until the game starts!`
          : phase === "30s"
            ? `⏰ **30 seconds left to ban a class!** <@${id}>, use \`/class ban <class>\` to choose ${action} now.`
            : `${phase === "60s" ? "⏳ **Last-minute reminder (1 minute left):**" : "🚫 **Class ban reminder:**"} <@${id}>, use \`/class ban <class>\` to choose ${action} before the game starts.`;
      await DiscordUtil.sendMessage(
        team === Team.RED ? "redTeamChat" : "blueTeamChat",
        {
          content: prompt,
          components: [captainBanRow(game, id)],
          allowedMentions: { parse: [], users: [id] },
        }
      );
    }
  }

  private static clearClassBanTimers() {
    if (this.classBanWarningTimeout) {
      clearTimeout(this.classBanWarningTimeout);
      this.classBanWarningTimeout = undefined;
    }
    if (this.classBanFinalWarningTimeout) {
      clearTimeout(this.classBanFinalWarningTimeout);
      this.classBanFinalWarningTimeout = undefined;
    }
    if (this.classBanDeadlineTimeout) {
      clearTimeout(this.classBanDeadlineTimeout);
      this.classBanDeadlineTimeout = undefined;
    }
  }

  public static async enforceClassBanDeadline(
    ownerToken?: string
  ): Promise<void> {
    const game = this.getCurrentGame();
    const token = ownerToken ?? game.getLifecycleToken();
    const operation = () => this.enforceClassBanDeadlineUnlocked(token);
    if (TeamCommand.instance)
      await TeamCommand.instance.runRosterOperation(operation);
    else await operation();
  }

  private static async enforceClassBanDeadlineUnlocked(
    ownerToken: string
  ): Promise<void> {
    const game = this.getCurrentGame();
    if (
      game.getLifecycleToken() !== ownerToken ||
      GameRecoveryCoordinator.isFrozen()
    )
      return;
    const redCaptain = game.getCaptainOfTeam("RED");
    const blueCaptain = game.getCaptainOfTeam("BLUE");
    const perCapLimit = game.getPerCaptainBanLimit();
    if (
      redCaptain &&
      game.getCaptainBanCount(redCaptain.discordSnowflake) < perCapLimit
    ) {
      game.lockCaptainBan(redCaptain.discordSnowflake);
      await DiscordUtil.sendMessage(
        "redTeamChat",
        "The class ban window has **closed**. You can no longer ban a class."
      );
    }
    if (game.getLifecycleToken() !== ownerToken) return;
    if (
      blueCaptain &&
      game.getCaptainBanCount(blueCaptain.discordSnowflake) < perCapLimit
    ) {
      game.lockCaptainBan(blueCaptain.discordSnowflake);
      await DiscordUtil.sendMessage(
        "blueTeamChat",
        "The class ban window has **closed**. You can no longer ban a class."
      );
    }

    if (game.getLifecycleToken() !== ownerToken) return;
    if (game.getClassBanLimit() > 0 && !game.areClassBansAnnounced()) {
      const byTeam = game.settings.nonSharedCaptainBannedClasses ?? {
        [Team.RED]: [],
        [Team.BLUE]: [],
      };
      game.settings.nonSharedCaptainBannedClasses = byTeam;
      const organiserBans = game.settings.organiserBannedClasses ?? [];
      const sharedCaptainBans = game.settings.sharedCaptainBannedClasses ?? [];
      let both: string[];
      let redOnly: string[];
      let blueOnly: string[];

      if (game.classBanMode === "shared") {
        // In shared mode, ALL bans are shared (organiser + any captain bans)
        const sharedSet = new Set([
          ...organiserBans,
          ...sharedCaptainBans,
          ...byTeam.RED,
          ...byTeam.BLUE,
        ]);
        both = Array.from(sharedSet);
        redOnly = [];
        blueOnly = [];
      } else {
        // Default behavior: organiser/shared captain bans + team-only bans
        const sharedSet = new Set([...organiserBans, ...sharedCaptainBans]);
        both = Array.from(sharedSet);
        redOnly = byTeam.RED.filter((c) => !sharedSet.has(c));
        blueOnly = byTeam.BLUE.filter((c) => !sharedSet.has(c));
      }
      const lockedEmbed = new EmbedBuilder()
        .setColor("DarkRed")
        .setTitle("❌ Class Bans Locked In")
        .addFields(
          {
            name: "🟨 Shared Bans",
            value: both.length ? both.map(prettifyName).join("\n") : "None",
            inline: true,
          },
          {
            name: "🔴 Red Can't Use",
            value: redOnly.length
              ? redOnly.map(prettifyName).join("\n")
              : "None",
            inline: true,
          },
          {
            name: "🔵 Blue Can't Use",
            value: blueOnly.length
              ? blueOnly.map(prettifyName).join("\n")
              : "None",
            inline: true,
          }
        )
        .setTimestamp();
      await DiscordUtil.sendMessage("gameFeed", { embeds: [lockedEmbed] });
      await DiscordUtil.sendMessage("redTeamChat", { embeds: [lockedEmbed] });
      await DiscordUtil.sendMessage("blueTeamChat", { embeds: [lockedEmbed] });
      if (
        game.getLifecycleToken() === ownerToken &&
        !GameRecoveryCoordinator.isFrozen()
      ) {
        game.markClassBansAnnounced();
      }
    }
  }

  public static scheduleCaptainTimers(guild: Guild): void {
    const game = this.getCurrentGame();
    if (!game.startTime) return;
    const token = game.getLifecycleToken();
    this.clearCaptainTimers();
    // The rest of the logic has been moved to AutoCaptainSelector; keep timer scheduling here.

    const now = Date.now();
    const reminderTime = new Date(game.startTime.getTime() - 20 * 60 * 1000);
    const enforceTime = new Date(game.startTime.getTime() - 15 * 60 * 1000);

    if (reminderTime.getTime() > now) {
      const remindCaptains = async () => {
        const done = GameRecoveryCoordinator.enterOperation();
        if (!done) {
          GameRecoveryCoordinator.deferUntilCaptureAborts(() => {
            void remindCaptains();
          });
          return;
        }
        try {
          if (
            game.getLifecycleToken() !== token ||
            !game.announced ||
            game.getGameStartStatus() !== "idle" ||
            game.isFinished
          )
            return;
          const redCap = game.getCaptainOfTeam("RED");
          const blueCap = game.getCaptainOfTeam("BLUE");
          const haveBoth = !!redCap && !!blueCap;
          if (
            haveBoth ||
            game.scenarios.automationBlock("captains") ||
            game.scenarios.automationBlock("draft")
          )
            return;
          await DiscordUtil.sendMessage(
            "gameFeed",
            "**Reminder**: Captains are still needed. If not set in time then two will be chosen at random."
          );
        } catch (e) {
          console.error("Error sending captain reminder:", e);
        } finally {
          done();
        }
      };
      this.captainReminderTimeout = setTimeout(
        remindCaptains,
        reminderTime.getTime() - now
      );
    }

    if (
      enforceTime.getTime() > now &&
      !(
        this.lastAttendanceRun?.token === token &&
        this.lastAttendanceRun.at === enforceTime.getTime()
      )
    ) {
      this.attendanceDeadline = { token, at: enforceTime.getTime() };
      const autoSelectCaptains = async () => {
        const done = GameRecoveryCoordinator.enterOperation();
        if (!done) {
          GameRecoveryCoordinator.deferUntilCaptureAborts(() => {
            void autoSelectCaptains();
          });
          return;
        }
        try {
          if (
            this.getCurrentGame() !== game ||
            game.getLifecycleToken() !== token ||
            !game.announced ||
            game.getGameStartStatus() !== "idle" ||
            game.isFinished
          )
            return;
          if (
            this.attendanceDeadline?.token !== token ||
            this.attendanceDeadline.at !== enforceTime.getTime()
          )
            return;
          this.lastAttendanceRun = { token, at: enforceTime.getTime() };
          if (
            await this.cancelForLowRegistrationAtAutomaticStart(
              guild,
              token,
              enforceTime.getTime()
            )
          ) {
            return;
          }

          if (
            game.getLifecycleToken() !== token ||
            !game.announced ||
            game.getGameStartStatus() !== "idle" ||
            game.startTime?.getTime() !== enforceTime.getTime() + 15 * 60_000
          )
            return;
          const captainBlock = game.scenarios.automationBlock("captains");
          const draftBlock = game.scenarios.automationBlock("draft");
          if (
            captainBlock ||
            (draftBlock && game.scenarios.definition?.capabilities.teams)
          ) {
            // Scenario-owned preparation is normal, not a failure. Its stage
            // reports unmet prerequisites itself.
            if (
              game.scenarios.phase === "needs_review" ||
              !game.scenarios.definition?.capabilities.teams
            )
              await DiscordUtil.sendMessage(
                "gameFeed",
                `⚠️ Automatic captain/draft preparation paused: ${captainBlock ?? draftBlock} Organisers should review the scenario.`
              );
            return;
          }
          // A scenario-owned draft may still use ordinary captain selection,
          // but must launch its own draft entry point instead of a snake draft.
          if (
            draftBlock &&
            game.getCaptainOfTeam("RED") &&
            game.getCaptainOfTeam("BLUE")
          ) {
            await this.attemptAutoStartDraft(guild);
            return;
          }
          const redCap = game.getCaptainOfTeam("RED");
          const blueCap = game.getCaptainOfTeam("BLUE");
          const haveBoth = !!redCap && !!blueCap;
          if (haveBoth) {
            await this.attemptAutoStartDraft(guild);
            return;
          }

          const teamCommand = TeamCommand.instance;
          const result = teamCommand
            ? await teamCommand.runRosterOperation(() =>
                game.getLifecycleToken() === token &&
                game.startTime?.getTime() ===
                  enforceTime.getTime() + 15 * 60_000
                  ? AutoCaptainSelector.randomiseCaptains(guild, false)
                  : Promise.resolve(undefined)
              )
            : await AutoCaptainSelector.randomiseCaptains(guild, false);
          if (!result || game.getLifecycleToken() !== token) return;
          if ("error" in result) {
            await DiscordUtil.sendMessage("gameFeed", result.error);
            return;
          }
          await DiscordUtil.sendMessage(
            "gameFeed",
            `**Captains have been auto-selected:**\n🔵 Blue: **${escapeIgn(result.blue.ignUsed ?? "Unknown")}**\n🔴 Red: **${escapeIgn(result.red.ignUsed ?? "Unknown")}**`
          );
          if (game.getLifecycleToken() === token)
            await this.attemptAutoStartDraft(guild);
        } catch (e) {
          console.error("Error enforcing auto-captain selection:", e);
        } finally {
          done();
        }
      };
      this.captainEnforceTimeout = setTimeout(
        autoSelectCaptains,
        enforceTime.getTime() - now
      );
    }
    // Arm attendance enforcement before any scenario stage at the same deadline.
    game.scenarios.syncTriggerSchedule(now, guild);
  }

  private static async cancelForLowRegistrationAtAutomaticStart(
    guild: Guild,
    token: string,
    at: number
  ): Promise<boolean> {
    const game = this.getCurrentGame();
    if (
      game.getLifecycleToken() !== token ||
      !game.announced ||
      !game.shouldAutoCancelForLowRegistration()
    )
      return false;
    return this.cancelCurrentGame(guild, token, true, at);
  }

  /** The scenario timer may fire first; apply the same attendance decision before preparing teams. */
  public static async attendanceAllowsScheduledScenario(
    guild: Guild,
    token: string,
    at: number
  ): Promise<boolean> {
    const deadline = this.attendanceDeadline;
    if (deadline?.token === token && deadline.at === at) {
      await this.cancelForLowRegistrationAtAutomaticStart(guild, token, at);
    }
    return this.getCurrentGame().getLifecycleToken() === token;
  }

  public static async attemptAutoStartDraft(guild: Guild): Promise<void> {
    const game = this.getCurrentGame();
    const token = game.getLifecycleToken();
    const teamCommand = TeamCommand.instance;
    if (!teamCommand || teamCommand.isTeamPickingSessionActive()) return;
    if (game.scenarios.automationBlock("draft")) {
      if (
        game.scenarios.definition?.triggers?.some(
          (t) => t.type === "on_draft_start"
        ) &&
        (await teamCommand.runRosterOperation(() =>
          teamCommand.allowAutomaticPicking(guild, token)
        ))
      )
        await game.scenarios.activateType("on_draft_start", guild);
      return;
    }
    if (game.teamsDecidedBy) {
      if (
        game.scenarios.definition?.capabilities.runtime &&
        game.hasFinalizedPlayableTeams()
      )
        await teamCommand.runRosterOperation(async () => {
          if (game.getLifecycleToken() === token)
            game.scenarios.prepareRuntime(guild);
        });
      if (
        game.scenarios.selectedId === "class-hex" &&
        game.hasFinalizedPlayableTeams() &&
        game.getCaptainOfTeam("RED") &&
        game.getCaptainOfTeam("BLUE")
      )
        await game.scenarios.activateType("on_teams_finalized", guild);
      return;
    }

    const redCap = game.getCaptainOfTeam("RED");
    const blueCap = game.getCaptainOfTeam("BLUE");
    if (!redCap || !blueCap) return;
    if (
      !(await teamCommand.runRosterOperation(() =>
        teamCommand.allowAutomaticPicking(guild, token)
      ))
    )
      return;

    const startDraft = async () => {
      try {
        if (
          this.getCurrentGame() !== game ||
          game.getLifecycleToken() !== token ||
          !game.announced ||
          game.isFinished ||
          game.getGameStartStatus() !== "idle"
        )
          return;
        // Draft extensions initialise before the first automatic pick. Custom
        // drafts are dispatched above instead of starting a snake session.
        if (game.scenarios.definition?.capabilities.normalDraft) {
          await game.scenarios.activateType("on_draft_start", guild);
          if (game.scenarios.automationBlock("draft")) return;
        }
        const started = await teamCommand.startAutomaticDraft(guild, token);
        if (!started) {
          console.warn(
            "Automatic draft not started; roster, captains or lifecycle changed."
          );
        }
      } catch (error) {
        console.error("Failed to auto-start draft team picking:", error);
      }
    };

    const undecidedCount = game.getPlayersOfTeam("UNDECIDED").length;
    if (undecidedCount % 2 === 0) {
      await startDraft();
      return;
    }

    await DiscordUtil.sendMessage(
      "registration",
      "⚠️ Registered players are uneven. Waiting 1 minute for another player to register; otherwise the last registered player will be removed and team picking will start."
    );

    if (this.draftAutoStartTimeout) {
      clearTimeout(this.draftAutoStartTimeout);
    }
    const startDelayedDraft = async () => {
      const done = GameRecoveryCoordinator.enterOperation();
      if (!done) {
        GameRecoveryCoordinator.deferUntilCaptureAborts(() => {
          void startDelayedDraft();
        });
        return;
      }
      try {
        const currentGame = this.getCurrentGame();
        if (
          currentGame !== game ||
          game.getLifecycleToken() !== token ||
          !game.announced ||
          game.isFinished ||
          game.getGameStartStatus() !== "idle"
        )
          return;
        if (teamCommand.isTeamPickingSessionActive()) return;
        if (currentGame.scenarios.automationBlock("draft")) return;
        if (currentGame.teamsDecidedBy) return;

        const red = currentGame.getCaptainOfTeam("RED");
        const blue = currentGame.getCaptainOfTeam("BLUE");
        if (!red || !blue) return;

        const undecided = currentGame.getPlayersOfTeam("UNDECIDED");
        if (undecided.length % 2 === 0) {
          await startDraft();
          return;
        }

        const removalId = this.getAutoBalanceRemovalId(currentGame);
        if (!removalId) {
          await DiscordUtil.sendMessage(
            "registration",
            "Unable to auto-balance teams to start picking. Please unregister a player manually."
          );
          return;
        }

        const removedPlayer = currentGame
          .getPlayers()
          .find((p) => p.discordSnowflake === removalId);
        const removedName = escapeText(
          removedPlayer?.ignUsed ?? "Unknown Player"
        );

        const removed = await teamCommand.runRosterOperation(async () => {
          if (
            this.getCurrentGame() !== game ||
            game.getLifecycleToken() !== token ||
            !game.announced ||
            game.getGameStartStatus() !== "idle" ||
            game.isFinished ||
            teamCommand.isTeamPickingSessionActive() ||
            game.scenarios.automationBlock("draft") ||
            game.teamsDecidedBy ||
            game.getPlayersOfTeam("UNDECIDED").length % 2 === 0 ||
            !game.getPlayers().some((p) => p.discordSnowflake === removalId)
          )
            return false;
          if (!(await teamCommand.allowAutomaticPicking(guild, token)))
            return false;
          await currentGame.removePlayerByDiscordId(removalId);
          return true;
        });
        if (!removed) return;
        await DiscordUtil.sendMessage(
          "registration",
          `Teams must be even to start picking. <@${removalId}> (${removedName}) was the last to register and has been removed. You may re-register if another player joins.`
        );

        await startDraft();
      } finally {
        done();
      }
    };
    this.draftAutoStartTimeout = setTimeout(startDelayedDraft, 60_000);
  }

  private static getAutoBalanceRemovalId(game: GameInstance): string | null {
    const isCaptain = (id: string) =>
      game.getCaptainOfTeam("RED")?.discordSnowflake === id ||
      game.getCaptainOfTeam("BLUE")?.discordSnowflake === id;

    const last = game.lastRegisteredSnowflake;
    if (
      last &&
      !isCaptain(last) &&
      game.getPlayers().some((p) => p.discordSnowflake === last)
    ) {
      return last;
    }

    const undecided = [...game.getPlayersOfTeam("UNDECIDED")].reverse();
    const fallback = undecided.find((p) => !isCaptain(p.discordSnowflake));
    return fallback?.discordSnowflake ?? null;
  }

  private static clearCaptainTimers() {
    this.attendanceDeadline = undefined;
    if (this.captainReminderTimeout) {
      clearTimeout(this.captainReminderTimeout);
      this.captainReminderTimeout = undefined;
    }
    if (this.captainEnforceTimeout) {
      clearTimeout(this.captainEnforceTimeout);
      this.captainEnforceTimeout = undefined;
    }
    if (this.draftAutoStartTimeout) {
      clearTimeout(this.draftAutoStartTimeout);
      this.draftAutoStartTimeout = undefined;
    }
  }
}
