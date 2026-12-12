import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  EmbedBuilder,
  Guild,
  Message,
  GuildMemberRoleManager,
  SlashCommandBuilder,
  SlashCommandSubcommandsOnlyBuilder,
  MessageFlags,
} from "discord.js";
import { Command } from "./CommandInterface";
import { CurrentGameManager } from "../logic/CurrentGameManager";
import { ConfigManager } from "../ConfigManager";
import { GameInstance } from "../database/GameInstance";
import { PlayerInstance } from "../database/PlayerInstance";
import { DraftTeamPickingSession } from "../logic/teams/DraftTeamPickingSession";
import { RandomTeamPickingSession } from "../logic/teams/RandomTeamPickingSession";
import { TeamPickingSession } from "../logic/teams/TeamPickingSession";
import { DiscordUtil } from "../util/DiscordUtil";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { escapeIgn } from "../util/Utils";
import { addPlayerListFields } from "../util/PlayerListFields";
import { createGameStartPrompt } from "./GameCommand";
import { Channels } from "../Channels";
import { GuildMembership } from "../logic/GuildMembership";
import { GameRecoveryCoordinator } from "../logic/ActiveGameRecovery";
import { ScenarioTeamPickingSession } from "../logic/scenarios/ScenarioTeamPickingSession";
import {
  ScenarioDraftSession,
  ScenarioDraftMode,
} from "../logic/scenarios/drafts/ScenarioDraftSession";
import { ScenarioTeamProposal } from "../logic/scenarios/ScenarioTypes";
import {
  bestEffortPresentation,
  discordErrorCode,
  fetchGuildMember,
  fetchGuildMembers,
} from "../util/DiscordFailures";
import { syncTeamRole } from "../util/TeamRoleSync";
import { eventDraftService, StartEventDraft } from "../logic/EventDraftService";
import {
  isEventPickingChannelCandidate,
  normalPickingBlockReason,
  rememberEventPickingChannel,
  routeEventPickingMessage,
} from "../logic/EventPickingOwnership";

export default class TeamCommand implements Command {
  static instance?: TeamCommand;
  public data: SlashCommandSubcommandsOnlyBuilder;
  public name = "team";
  public description = "Manage teams";
  public buttonIds: string[] = [
    "random-team-accept",
    "random-team-generate-reroll",
    "random-team-generate-cancel",
    "draft-accept",
    "draft-cancel",
    "scenario-team-accept",
    "scenario-team-cancel",
  ];

  teamPickingSession?: TeamPickingSession;
  private serialTail: Promise<void> = Promise.resolve();
  private automaticPickingNotice?: { token: string; reason: string };

  private async serialise<T>(task: () => Promise<T>): Promise<T> {
    // Register before waiting on the existing queue: capture must not overlook waiters.
    const done = GameRecoveryCoordinator.enterOperation();
    if (!done)
      throw new Error(
        GameRecoveryCoordinator.getBlockReason() ??
          "Game recovery is in progress"
      );
    const previous = this.serialTail;
    let release!: () => void;
    this.serialTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queuedAt = Date.now();
    try {
      await previous;
      const wait = Date.now() - queuedAt;
      if (wait >= 250) console.info(`event=game.roster.lock wait_ms=${wait}`);
      return await task();
    } finally {
      release();
      done();
    }
  }

  async runRosterOperation<T>(task: () => Promise<T>): Promise<T> {
    return this.serialise(task);
  }

  /** The only Discord-facing event acquisition path. Normal roster queue first, then event transaction. */
  async startEventDraft(input: StartEventDraft) {
    return this.serialise(async () => {
      if (this.isTeamPickingSessionActive())
        throw new Error(
          "Cancel or finish the active Friendly War team-picking session first."
        );
      const view = await eventDraftService.startDraft(
        input,
        async (channelId) => {
          const channel = Channels.teamPicking;
          return channel?.id === channelId ? channel.guild.id : null;
        }
      );
      rememberEventPickingChannel(input.guildId, view);
      return view;
    });
  }

  async allowAutomaticPicking(guild: Guild, token: string): Promise<boolean> {
    const reason = await normalPickingBlockReason(guild.id);
    if (!reason) {
      this.automaticPickingNotice = undefined;
      return true;
    }
    if (
      this.automaticPickingNotice?.token !== token ||
      this.automaticPickingNotice.reason !== reason
    ) {
      this.automaticPickingNotice = { token, reason };
      await bestEffortPresentation("draft.ownership.blocked", () =>
        DiscordUtil.sendMessage(
          "gameFeed",
          `⚠️ Automatic team picking skipped: ${reason}`
        )
      );
    }
    return false;
  }

  async routeEventPickingMessage(message: Message<boolean>): Promise<boolean> {
    if (!isEventPickingChannelCandidate(message)) return false;
    return this.serialise(() => routeEventPickingMessage(message));
  }

  private async initializeSession(
    session: TeamPickingSession,
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    this.teamPickingSession = session;
    try {
      await session.initialize(interaction);
      if (session.getState() === "cancelled")
        await this.resetTeamPickingSession();
    } catch (error) {
      try {
        if (this.teamPickingSession === session)
          await this.resetTeamPickingSession();
      } catch (cleanupError) {
        console.error(
          "Failed to cancel incomplete team-generation session",
          cleanupError
        );
      }
      throw error;
    }
  }

  /** Automatic starts use the same roster lock and reconciliation as /team generate. */
  async startAutomaticDraft(
    guild: Guild,
    token = CurrentGameManager.getCurrentGame().getLifecycleToken()
  ): Promise<boolean> {
    return this.serialise(async () => {
      const game = CurrentGameManager.getCurrentGame();
      if (
        game.getLifecycleToken() !== token ||
        !game.announced ||
        game.isFinished ||
        game.getGameStartStatus() !== "idle" ||
        game.teamsDecidedBy ||
        this.teamPickingSession ||
        game.scenarios.automationBlock("draft")
      )
        return false;

      if (!(await this.allowAutomaticPicking(guild, token))) return false;
      try {
        await GuildMembership.reconcile(guild, this);
      } catch (error) {
        console.error(
          "Automatic draft blocked by uncertain guild membership",
          error
        );
        return false;
      }
      if (
        game.getLifecycleToken() !== token ||
        !game.announced ||
        game.getGameStartStatus() !== "idle" ||
        game.isFinished ||
        game.scenarios.automationBlock("draft") ||
        !game.getCaptainOfTeam("RED") ||
        !game.getCaptainOfTeam("BLUE") ||
        game.getPlayersOfTeam("UNDECIDED").length % 2 !== 0
      )
        return false;

      const session = new DraftTeamPickingSession("snake");
      this.teamPickingSession = session;
      const interaction = {
        editReply: async (_: unknown) => {},
        guild,
      } as unknown as ChatInputCommandInteraction;
      try {
        await session.initialize(interaction);
        if (
          game.getLifecycleToken() !== token ||
          session.getState() !== "inProgress"
        ) {
          await this.resetTeamPickingSession();
          return false;
        }
        return true;
      } catch (error) {
        await this.resetTeamPickingSession();
        throw error;
      }
    });
  }

  /** Only call from the scenario activation hook: it already owns the roster lock. */
  async startScenarioDraftUnderLock(mode: ScenarioDraftMode): Promise<void> {
    const game = CurrentGameManager.getCurrentGame();
    const expected = mode === "masked" ? "masked-draft" : "draft-roulette";
    if (
      game.scenarios.selectedId !== expected ||
      game.scenarios.phase !== "collecting" ||
      this.isTeamPickingSessionActive() ||
      game.teamsDecidedBy
    )
      throw new Error(
        "Scenario draft cannot start in this phase or while another session is active."
      );
    const blocked = await normalPickingBlockReason();
    if (blocked) throw new Error(blocked);
    game.scenarios.assertCapturedRoster("draft");
    const session = new ScenarioDraftSession(mode);
    this.teamPickingSession = session;
    try {
      await session.initialize({
        editReply: async () => {},
      } as unknown as ChatInputCommandInteraction);
      await bestEffortPresentation("scenario-draft.class-ban-reminder", () =>
        CurrentGameManager.sendClassBanReminders(game, "draft")
      );
    } catch (error) {
      await session.cancelSession();
      if (this.teamPickingSession === session)
        this.teamPickingSession = undefined;
      throw error;
    }
  }

  /** Scenario-created teams go through the same serialized preview and role finalisation as normal teams. */
  async previewScenarioTeams(
    guild: Guild,
    proposal: ScenarioTeamProposal,
    expectedToken?: string,
    expectedRevision?: string
  ): Promise<void> {
    await this.serialise(async () => {
      const game = CurrentGameManager.getCurrentGame();
      const token = game.getLifecycleToken();
      const revision = game.scenarios.controlRevision;
      if (
        (expectedToken && expectedToken !== token) ||
        (expectedRevision && expectedRevision !== revision)
      )
        throw new Error("That scenario proposal has changed.");
      if (this.isTeamPickingSessionActive() || game.teamsDecidedBy)
        throw new Error("Another team-selection session already exists.");
      const blocked = await normalPickingBlockReason(guild.id);
      if (blocked) throw new Error(blocked);
      await GuildMembership.reconcile(guild, this);
      if (
        game.getLifecycleToken() !== token ||
        game.scenarios.phase !== "ready" ||
        game.scenarios.controlRevision !== revision
      )
        throw new Error(
          "Scenario or roster changed before preview; recalculate teams."
        );
      const session = new ScenarioTeamPickingSession(proposal);
      await session.publishPreview();
      this.teamPickingSession = session;
    });
  }

  /** Complete a reviewed captain-election result without bypassing roster/role safeguards. */
  async confirmScenarioCaptains(
    guild: Guild,
    redId: string,
    blueId: string,
    expectedRevision?: string
  ): Promise<void> {
    await this.serialise(async () => {
      const game = CurrentGameManager.getCurrentGame();
      const token = game.getLifecycleToken();
      if (
        !game.announced ||
        game.getGameStartStatus() !== "idle" ||
        game.isFinished ||
        game.teamsDecidedBy ||
        this.isTeamPickingSessionActive() ||
        game.scenarios.phase !== "ready" ||
        !game.scenarios.definition?.capabilities.captains ||
        (expectedRevision !== undefined &&
          game.scenarios.controlRevision !== expectedRevision)
      )
        throw new Error(
          "No ready, organiser-reviewed captain-election result is available."
        );
      if (redId === blueId)
        throw new Error("Captains must be different registered players.");
      // Reconcile membership before trusting the election's candidate set.
      await GuildMembership.reconcile(guild, this);
      const red = game.getPlayers().find((p) => p.discordSnowflake === redId);
      const blue = game.getPlayers().find((p) => p.discordSnowflake === blueId);
      if (
        !red ||
        !blue ||
        game.getLifecycleToken() !== token ||
        game.scenarios.phase !== "ready"
      )
        throw new Error(
          "A candidate or game changed; rebuild the captain-election result."
        );
      game.scenarios.assertCapturedRosters();
      const previous = [
        game.getCaptainOfTeam("RED"),
        game.getCaptainOfTeam("BLUE"),
      ];
      const removed = previous.filter(
        (p): p is PlayerInstance =>
          !!p && p.discordSnowflake !== redId && p.discordSnowflake !== blueId
      );
      const redMember = await fetchGuildMember(guild, redId);
      const blueMember = await fetchGuildMember(guild, blueId);
      const oldMembers = await Promise.all(
        removed.map((p) => fetchGuildMember(guild, p.discordSnowflake))
      );
      if (
        !redMember ||
        !blueMember ||
        oldMembers.some((member) => !member) ||
        game.getLifecycleToken() !== token ||
        game.scenarios.phase !== "ready"
      )
        throw new Error(
          "Candidate membership could not be verified; retry after review."
        );
      const roles = ConfigManager.getConfig().roles;
      if (
        game.scenarios.selectedId === "peoples-captains" &&
        game.scenarios.snapshot()?.version === 2
      )
        game.scenarios.setData("roleAssignmentStarted", true);
      try {
        for (const [member, team] of [
          [redMember, "RED"],
          [blueMember, "BLUE"],
        ] as const) {
          await member.roles.add(roles.captainRole);
          await member.roles.add(
            team === "RED" ? roles.redTeamRole : roles.blueTeamRole
          );
          await member.roles.remove(
            team === "RED" ? roles.blueTeamRole : roles.redTeamRole
          );
        }
        for (const member of oldMembers) {
          await member!.roles.remove(roles.captainRole);
          await member!.roles.remove(roles.blueTeamRole);
          await member!.roles.remove(roles.redTeamRole);
        }
        if (
          game.getLifecycleToken() !== token ||
          game.scenarios.phase !== "ready"
        )
          throw new Error("Game changed while assigning Discord roles.");
        game.setTeamCaptain("RED", red);
        game.setTeamCaptain("BLUE", blue);
        game.scenarios.complete();
      } catch (error) {
        game.scenarios.needsReview(
          "Captain role assignment was interrupted; inspect Discord roles before retrying."
        );
        throw error;
      }
    });
  }

  async handleGuildDeparture(
    userId: string,
    guildId: string
  ): Promise<boolean> {
    // Gateway events are scoped to the configured game guild and the game
    // that existed when the event arrived, not the game at queue execution.
    if (Channels.gameFeed?.guild?.id !== guildId) return false;
    const token = CurrentGameManager.getCurrentGame().getLifecycleToken();
    return this.serialise(async () => {
      const game = CurrentGameManager.getCurrentGame();
      const guild = Channels.gameFeed?.guild;
      if (
        game.getLifecycleToken() !== token ||
        guild?.id !== guildId ||
        !game.announced ||
        game.isFinished ||
        game.getGameStartStatus() !== "idle" ||
        !game.getPlayers().some((player) => player.discordSnowflake === userId)
      )
        return false;
      // A queued gateway event is not proof that the member is still absent.
      // Only Discord's explicit Unknown Member permits removal; other errors
      // propagate to the gateway handler and leave the roster intact.
      if (await fetchGuildMember(guild, userId)) return false;
      if (
        game.getLifecycleToken() !== token ||
        Channels.gameFeed?.guild?.id !== guildId
      )
        return false;
      return GuildMembership.handleDeparture(userId, this);
    });
  }

  async handleTeamPickingMessage(
    message: Message<boolean>,
    eventAlreadyChecked = false
  ): Promise<void> {
    await this.serialise(async () => {
      // A message that already passed ordinary routing must not become a pick
      // for a newly acquired event. Recheck only to suppress normal handling.
      if (await routeEventPickingMessage(message, !eventAlreadyChecked)) return;
      const session = this.teamPickingSession;
      if (session?.getState() === "inProgress") {
        await session.handleMessage(message);
      }
    });
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const subcommand = interaction.options.getSubcommand();
    if (
      ["generate", "reset", "scenario-fallback", "cancel"].includes(subcommand)
    ) {
      await interaction.deferReply();
      await this.serialise(() => this.executeUnlocked(interaction));
    } else {
      await this.executeUnlocked(interaction);
    }
  }

  constructor() {
    TeamCommand.instance = this;
    this.data = new SlashCommandBuilder()
      .setName(this.name)
      .setDescription(this.description)
      .addSubcommand((subcommand) =>
        subcommand
          .setName("generate")
          .setDescription("Generate teams")
          .addStringOption((option) =>
            option
              .setName("method")
              .setDescription("Method to generate teams")
              .setRequired(true)
              .addChoices(
                { name: "snake draft", value: "snake" },
                { name: "draft", value: "draft" },
                { name: "elo", value: "elo" },
                { name: "balance", value: "balance" },
                { name: "random", value: "random" }
              )
          )
      )
      .addSubcommand((subcommand) =>
        subcommand.setName("reset").setDescription("Reset the teams")
      )
      .addSubcommand((subcommand) =>
        subcommand.setName("list").setDescription("List the current teams")
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName("scenario-fallback")
          .setDescription(
            "Organiser: cancel a stalled scenario and use normal team selection"
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName("cancel")
          .setDescription("Cancel the current team picking session")
      );
  }

  private async executeUnlocked(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    const config = ConfigManager.getConfig();
    const subcommand = interaction.options.getSubcommand();
    const member = DiscordUtil.getGuildMember(interaction);
    const isOrganiser =
      member?.roles instanceof GuildMemberRoleManager &&
      member.roles.cache.has(config.roles.organiserRole);

    const game = CurrentGameManager.getCurrentGame();

    try {
      if (
        ["generate", "reset"].includes(subcommand) &&
        (game.getGameStartStatus() !== "idle" || game.isFinished)
      ) {
        await DiscordUtil.reply(
          interaction,
          "Teams cannot be changed after the game starts."
        );
        return;
      }
      switch (subcommand) {
        case "scenario-fallback": {
          if (!isOrganiser) {
            await DiscordUtil.reply(
              interaction,
              "Only organisers can cancel a scenario."
            );
            return;
          }
          if (
            !game.announced ||
            !game.scenarios.selectedId ||
            game.hasFinalizedPlayableTeams() ||
            this.isTeamPickingSessionActive() ||
            game.isFinished ||
            game.getGameStartStatus() !== "idle"
          ) {
            await DiscordUtil.reply(
              interaction,
              "No eligible pre-game scenario fallback. Cancel active team picking first, or use the normal completed-game workflow."
            );
            return;
          }
          const previous = game.scenarios.definition?.name ?? "Scenario";
          await game.scenarios.cancel();
          await DiscordUtil.sendMessage(
            "gameFeed",
            `⚠️ Organiser cancelled ${previous}. Normal captain/team selection is now available. Check existing captains, roster and roles before proceeding.`
          );
          await DiscordUtil.editReply(
            interaction,
            "Scenario cancelled. Review any existing captains and roles, then use /captain and /team generate as normal."
          );
          break;
        }
        case "generate": {
          if (!isOrganiser) {
            await DiscordUtil.reply(
              interaction,
              "You do not have permission to run this command!"
            );
            return;
          }

          if (!game.announced) {
            await DiscordUtil.reply(
              interaction,
              "A game has not been announced yet. Please use `/announce start`."
            );
            return;
          }

          const scenarioBlock =
            game.scenarios.automationBlock("teams") ??
            game.scenarios.automationBlock("captains") ??
            game.scenarios.automationBlock("draft");
          if (scenarioBlock) {
            await DiscordUtil.reply(interaction, scenarioBlock);
            return;
          }
          if (this.isTeamPickingSessionActive()) {
            await DiscordUtil.reply(
              interaction,
              "A team picking session is already in process. Cancel that one before creating another."
            );
            return;
          }
          if (!interaction.guild) {
            await DiscordUtil.reply(
              interaction,
              "This command requires a guild."
            );
            return;
          }
          const blocked = await normalPickingBlockReason(interaction.guild.id);
          if (blocked) {
            await DiscordUtil.reply(interaction, blocked);
            return;
          }
          if (this.teamPickingSession) this.teamPickingSession = undefined;
          try {
            const departed = await GuildMembership.reconcile(
              interaction.guild,
              this
            );
            if (departed.length)
              console.warn(
                `Removed ${departed.length} absent players before generation`
              );
          } catch (error) {
            console.error(
              "Team generation blocked by uncertain member lookup",
              error
            );
            await DiscordUtil.reply(
              interaction,
              "Could not verify the roster with Discord. No teams were generated; please retry."
            );
            return;
          }
          if (game.getPlayers().length < 2) {
            await DiscordUtil.reply(
              interaction,
              "At least two present, registered players are required to generate teams."
            );
            return;
          }
          const method = interaction.options.getString("method");
          if (
            (method === "draft" || method === "snake") &&
            (!game.getCaptainOfTeam("RED") || !game.getCaptainOfTeam("BLUE"))
          ) {
            await DiscordUtil.reply(
              interaction,
              "You can't draft teams without setting captains for both teams first!"
            );
            return;
          }

          if (method === "draft" || method === "snake") {
            const undecidedCount = game.getPlayersOfTeam("UNDECIDED").length;
            if (undecidedCount % 2 !== 0) {
              await DiscordUtil.reply(
                interaction,
                "You need an even number of registered players to start draft team picking."
              );
              return;
            }
          }

          const teamPickingChannelIds = [config.channels.teamPickingChat];
          try {
            await DiscordUtil.cleanUpAllChannelMessages(
              interaction.guild!,
              teamPickingChannelIds
            );
          } catch (error) {
            console.error(
              "Failed to clean up team picking chat while generating teams:",
              error
            );
          }

          switch (method) {
            case "random":
              await this.initializeSession(
                new RandomTeamPickingSession("random"),
                interaction
              );
              break;
            case "draft":
              await this.initializeSession(
                new DraftTeamPickingSession("draft"),
                interaction
              );
              break;
            case "snake":
              await this.initializeSession(
                new DraftTeamPickingSession("snake"),
                interaction
              );
              break;
            case "elo":
              await this.initializeSession(
                new RandomTeamPickingSession("elo"),
                interaction
              );
              break;
            case "balance":
              await this.initializeSession(
                new RandomTeamPickingSession("balance"),
                interaction
              );
              break;
          }

          const redTeam = [...game.getPlayersOfTeam("RED")];
          const blueTeam = [...game.getPlayersOfTeam("BLUE")];
          const roleWarnings: string[] = [];

          for (const player of redTeam) {
            if (
              !DiscordUtil.isValidSnowflake(player.discordSnowflake) &&
              PermissionsUtil.isDebugEnabled()
            ) {
              console.log(
                `Skipping invalid snowflake as probably a fake player: ${player.discordSnowflake}`
              );
              continue;
            }

            try {
              const discordUser = await interaction.guild?.members.fetch(
                player.discordSnowflake
              );
              if (discordUser) {
                await discordUser.roles.remove(config.roles.blueTeamRole);
                await discordUser.roles.add(config.roles.redTeamRole);
              }
            } catch (error) {
              console.error(
                `Role sync failed guild=${interaction.guild.id} member=${player.discordSnowflake} team=RED code=${discordErrorCode(error) ?? "other"}`,
                error
              );
              if (discordErrorCode(error) === 10007) {
                await GuildMembership.handleDeparture(
                  player.discordSnowflake,
                  this
                );
              } else {
                roleWarnings.push(player.ignUsed ?? player.discordSnowflake);
              }
            }
          }

          for (const player of blueTeam) {
            if (
              !DiscordUtil.isValidSnowflake(player.discordSnowflake) &&
              PermissionsUtil.isDebugEnabled()
            ) {
              console.log(
                `Skipping invalid snowflake as probably a fake player: ${player.discordSnowflake}`
              );
              continue;
            }

            try {
              const discordUser = await interaction.guild?.members.fetch(
                player.discordSnowflake
              );
              if (discordUser) {
                await discordUser.roles.remove(config.roles.redTeamRole);
                await discordUser.roles.add(config.roles.blueTeamRole);
              }
            } catch (error) {
              console.error(
                `Role sync failed guild=${interaction.guild.id} member=${player.discordSnowflake} team=BLUE code=${discordErrorCode(error) ?? "other"}`,
                error
              );
              if (discordErrorCode(error) === 10007) {
                await GuildMembership.handleDeparture(
                  player.discordSnowflake,
                  this
                );
              } else {
                roleWarnings.push(player.ignUsed ?? player.discordSnowflake);
              }
            }
          }

          await DiscordUtil.editReply(interaction, {
            content: !this.isTeamPickingSessionActive()
              ? "Team generation was cancelled because the roster changed."
              : roleWarnings.length
                ? `Team picking started, but role changes failed for ${roleWarnings.length} player(s). Check Discord roles before starting the match.`
                : "Team picking now in progress.",
          });
          break;
        }

        case "reset": {
          if (!isOrganiser) {
            await DiscordUtil.reply(
              interaction,
              "You do not have permission to run this command!"
            );
            return;
          }

          await this.resetTeamPickingSession();
          game.changeHowTeamsDecided(null);
          game.resetTeams();
          const redCaptainId = game.getCaptainOfTeam("RED")?.discordSnowflake;
          const blueCaptainId = game.getCaptainOfTeam("BLUE")?.discordSnowflake;
          let rolesIncomplete = false;
          try {
            const members = await interaction.guild?.members.fetch();

            if (members) {
              for (const member of members.values()) {
                if (
                  member.id !== redCaptainId &&
                  member.roles.cache.has(config.roles.redTeamRole)
                ) {
                  await member.roles.remove(config.roles.redTeamRole);
                }
                if (
                  member.id !== blueCaptainId &&
                  member.roles.cache.has(config.roles.blueTeamRole)
                ) {
                  await member.roles.remove(config.roles.blueTeamRole);
                }
                if (
                  member.id !== redCaptainId &&
                  member.id !== blueCaptainId &&
                  member.roles.cache.has(config.roles.captainRole)
                ) {
                  await member.roles.remove(config.roles.captainRole);
                }
              }
            }
          } catch (error) {
            rolesIncomplete = true;
            console.error(
              `Team reset completed but Discord role cleanup failed guild=${interaction.guild?.id}`,
              error
            );
          }
          await DiscordUtil.editReply(interaction, {
            content: rolesIncomplete
              ? "Teams were reset in the game, but Discord roles could not be completely cleaned up. Check roles before continuing."
              : "Teams have been reset!",
          });
          break;
        }

        case "list": {
          {
            await interaction.deferReply();
            const embed = this.createTeamViewEmbed(game);
            await DiscordUtil.editReply(interaction, {
              ...embed,
              ...(game.recoveryPausedWorkflows.length
                ? {
                    content: `Recovered game: optional workflows paused. ${game.recoveryPausedWorkflows.join("; ").slice(0, 1500)}`,
                  }
                : {}),
            });
          }
          break;
        }

        case "cancel": {
          if (!isOrganiser) {
            await DiscordUtil.reply(
              interaction,
              "You do not have permission to run this command!"
            );
            return;
          }

          if (!this.isTeamPickingSessionActive()) {
            await DiscordUtil.reply(
              interaction,
              "No team picking session is currently active."
            );
            return;
          }

          if (
            game.isRestarting ||
            game.isFinished ||
            game.getGameStartStatus() === "starting"
          ) {
            await DiscordUtil.reply(
              interaction,
              "Cannot cancel picking during a game transition or after finishing."
            );
            return;
          }
          await this.resetTeamPickingSession();
          await DiscordUtil.reply(
            interaction,
            "The current team picking session has been cancelled.",
            false
          );
          break;
        }

        default:
          await DiscordUtil.reply(interaction, "Invalid subcommand!");
          return;
      }
    } catch (error) {
      console.error(
        `Team command failed subcommand=${subcommand} guild=${interaction.guild?.id ?? "unknown"} code=${discordErrorCode(error) ?? "other"}`,
        error
      );
      // A response failure must not roll back an otherwise successful mutation.
      if (discordErrorCode(error) === 10062) {
        console.warn(
          "Team command response expired; check actual game state before retrying"
        );
        return;
      }
      try {
        await DiscordUtil.reply(
          interaction,
          "The team operation failed. Some Discord changes may have been applied; check teams and roles before retrying."
        );
      } catch (replyError) {
        console.warn(
          `Cannot deliver team command error response code=${discordErrorCode(replyError) ?? "other"}`
        );
      }
    }
  }

  createTeamViewEmbed(game: GameInstance) {
    const redPlayers: PlayerInstance[] = game.getPlayersOfTeam("RED");
    const bluePlayers: PlayerInstance[] = game.getPlayersOfTeam("BLUE");

    const redCaptain = game.getCaptainOfTeam("RED");
    const blueCaptain = game.getCaptainOfTeam("BLUE");

    const formatPlayers = (
      players: PlayerInstance[],
      captain: PlayerInstance | undefined
    ): string[] => {
      const formatName = (text: string | undefined): string =>
        text ? escapeIgn(text) : "Unknown Player";
      const sortedPlayers = captain
        ? [captain, ...players.filter((player) => player !== captain)]
        : players;
      return sortedPlayers.map((player, index) =>
        index === 0 && captain
          ? `**${formatName(player.ignUsed)}**`
          : formatName(player.ignUsed)
      );
    };

    const bluePlayersString = formatPlayers(bluePlayers, blueCaptain);
    const redPlayersString = formatPlayers(redPlayers, redCaptain);

    const embed = new EmbedBuilder().setColor("#0099ff").setTitle("Teams");
    addPlayerListFields(embed, [
      {
        name: `🔵 Blue Team [${bluePlayers.length}] 🔵`,
        entries: bluePlayersString,
        inline: true,
      },
      {
        name: `🔴 Red Team [${redPlayers.length}] 🔴`,
        entries: redPlayersString,
        inline: true,
      },
    ]);

    return { embeds: [embed] };
  }

  private async setRoles(guild: Guild) {
    const game = CurrentGameManager.getCurrentGame();
    const config = ConfigManager.getConfig();

    const redTeam = game.getPlayersOfTeam("RED");
    for (const element of redTeam) {
      const discordUser = await guild.members.fetch(element.discordSnowflake);
      await discordUser?.roles.remove(config.roles.blueTeamRole);
      discordUser?.roles.add(config.roles.redTeamRole);
    }

    const blueTeam = game.getPlayersOfTeam("BLUE");
    for (const element of blueTeam) {
      const discordUser = await guild.members.fetch(element.discordSnowflake);
      await discordUser?.roles.remove(config.roles.redTeamRole);
      discordUser?.roles.add(config.roles.blueTeamRole);
    }
  }

  /** Role changes are a recoverable projection of finalized game state. */
  private async syncFinalizedTeamRoles(
    guild: Guild,
    syncCaptains = false
  ): Promise<string[]> {
    const warnings: string[] = [];
    const game = CurrentGameManager.getCurrentGame();
    const config = ConfigManager.getConfig();
    const started = Date.now();
    const counts = { changed: 0, avoided: 0 };
    const members = await fetchGuildMembers(
      guild,
      [...game.getPlayersOfTeam("RED"), ...game.getPlayersOfTeam("BLUE")].map(
        (player) => player.discordSnowflake
      )
    );
    for (const team of ["RED", "BLUE"] as const) {
      const players = [...game.getPlayersOfTeam(team)];
      const wrongRole =
        team === "RED" ? config.roles.blueTeamRole : config.roles.redTeamRole;
      const correctRole =
        team === "RED" ? config.roles.redTeamRole : config.roles.blueTeamRole;
      for (let i = 0; i < players.length; i += 5) {
        const batch = players.slice(i, i + 5);
        const results = await Promise.allSettled(
          batch.map(async (player) => {
            const result = members.get(player.discordSnowflake);
            if (!result) throw new Error("Missing membership verification");
            if (result.status === "rejected") throw result.reason;
            if (!result.value) return false;
            await syncTeamRole(
              result.value,
              correctRole,
              wrongRole,
              counts,
              syncCaptains
                ? {
                    role: config.roles.captainRole,
                    enabled: Boolean(player.captain),
                  }
                : undefined
            );
            return true;
          })
        );
        // Departure handling mutates the roster/session; keep it serial.
        for (const [index, result] of results.entries()) {
          const player = batch[index];
          if (result.status === "fulfilled" && result.value) continue;
          if (
            result.status === "fulfilled" ||
            discordErrorCode(result.reason) === 10007
          ) {
            await GuildMembership.handleDeparture(
              player.discordSnowflake,
              this
            );
          }
          if (result.status === "fulfilled") {
            warnings.push(
              `${player.ignUsed ?? player.discordSnowflake} left the guild`
            );
          } else {
            console.error(
              `Final role sync failed guild=${guild.id} member=${player.discordSnowflake} team=${team} code=${discordErrorCode(result.reason) ?? "other"}`,
              result.reason
            );
            warnings.push(player.ignUsed ?? player.discordSnowflake);
          }
        }
      }
    }
    console.info(
      `event=team.roles.sync game=${game.getLifecycleToken()} changed=${counts.changed} avoided=${counts.avoided} warnings=${warnings.length} duration_ms=${Date.now() - started}`
    );
    return warnings;
  }

  public async handleButtonPress(interaction: ButtonInteraction) {
    await this.serialise(async () => {
      const session = this.teamPickingSession;
      if (
        !interaction.guild ||
        !session ||
        session.getState() !== "inProgress"
      ) {
        if (!interaction.deferred && !interaction.replied) {
          await interaction.reply({
            content: "This team-picking session has expired.",
            flags: MessageFlags.Ephemeral,
          });
        }
        return;
      }
      if (
        session instanceof ScenarioTeamPickingSession ||
        session instanceof ScenarioDraftSession ||
        (session instanceof DraftTeamPickingSession &&
          CurrentGameManager.getCurrentGame().scenarios.selectedId ===
            "captains-wildcards")
      ) {
        let member;
        try {
          member = await fetchGuildMember(
            interaction.guild,
            interaction.user.id
          );
        } catch {
          member = null;
        }
        if (
          (Channels.teamPicking?.guild &&
            interaction.guild.id !== Channels.teamPicking.guild.id) ||
          !PermissionsUtil.hasRole(member ?? undefined, "organiserRole")
        ) {
          await interaction.reply({
            content: "Only verified organisers can confirm scenario teams.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
      }
      const ownedIds = [
        session.embedMessage?.id,
        session instanceof DraftTeamPickingSession ||
        session instanceof ScenarioDraftSession
          ? session.finalizeMessage?.id
          : undefined,
      ].filter(Boolean);
      const draftFinalization =
        session instanceof DraftTeamPickingSession ||
        session instanceof ScenarioDraftSession;
      if (
        interaction.message?.id &&
        ((draftFinalization &&
          interaction.customId === "draft-accept" &&
          interaction.message.id !== session.finalizeMessage?.id) ||
          (ownedIds.length > 0 && !ownedIds.includes(interaction.message.id)))
      ) {
        await interaction.reply({
          content: "That button belongs to an old team-picking session.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      {
        const previousState = session.getState();
        await session.handleInteraction(interaction);
        const state = session.getState();
        switch (state) {
          case "finalized":
            //FIXME should update original "Team picking in progress.." message to say something else too
            if (session.embedMessage?.embeds?.[0]) {
              await bestEffortPresentation("team.finalized.edit", async () => {
                const updatedEmbed = EmbedBuilder.from(
                  session.embedMessage!.embeds[0]
                ).setFooter({ text: "Teams have been locked." });
                await session.embedMessage!.edit({
                  embeds: [updatedEmbed],
                  components: [],
                });
              });
            }
            if (previousState !== "finalized") {
              const warnings =
                session instanceof RandomTeamPickingSession ||
                session instanceof ScenarioTeamPickingSession ||
                session instanceof ScenarioDraftSession ||
                session instanceof DraftTeamPickingSession
                  ? await this.syncFinalizedTeamRoles(
                      interaction.guild,
                      session instanceof ScenarioTeamPickingSession ||
                        session instanceof RandomTeamPickingSession
                    )
                  : [];
              const finalizedGame = CurrentGameManager.getCurrentGame();
              await finalizedGame.scenarios.onTeamsFinalized(interaction.guild);
              console.info(
                `event=team.finalize game=${finalizedGame.getLifecycleToken()} outcome=${warnings.length || !finalizedGame.hasFinalizedPlayableTeams() ? "failed" : "succeeded"} method=${finalizedGame.teamsDecidedBy ?? "unknown"} role_warnings=${warnings.length}`
              );
              if (
                warnings.length ||
                (!CurrentGameManager.getCurrentGame().teamsDecidedBy &&
                  (session instanceof RandomTeamPickingSession ||
                    session instanceof DraftTeamPickingSession))
              ) {
                await interaction.followUp({
                  content: `Teams were selected, but ${warnings.length} Discord role/member change(s) need attention. Do not start the game until roles and roster are checked. Use /team reset to recover.`,
                });
              } else {
                await bestEffortPresentation("team.start.prompt", () =>
                  interaction.followUp(
                    createGameStartPrompt(
                      "Teams have been selected! Start game?"
                    )
                  )
                );
              }
            }
            break;
          case "cancelled":
            await this.resetTeamPickingSession();
            break;
        }
      }
    });
  }

  public async resetTeamPickingSession(): Promise<void> {
    const session = this.teamPickingSession;
    if (!session) return;
    try {
      // Let the session inspect its prior state before deciding whether this
      // is an actual cancellation or just cleanup of a finalized draft.
      await session.cancelSession?.();
    } finally {
      session.state = "cancelled";
      if (this.teamPickingSession === session)
        this.teamPickingSession = undefined;
    }
  }

  public isTeamPickingSessionActive(): boolean {
    return this.teamPickingSession?.getState() === "inProgress";
  }
}
