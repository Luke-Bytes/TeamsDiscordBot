import AskCommand from "./AskCommand";
import EventCommand from "./EventCommand";
import EventGameCommand from "./EventGameCommand";
import { validateCommandSizes } from "./CommandSize";
import SignCommand from "./SignCommand";
import NeedCommand from "./NeedCommand";
import {
  REST,
  Routes,
  Interaction,
  ApplicationCommandType,
  MessageFlags,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import "dotenv/config";
import { ConfigManager } from "../ConfigManager";
import AnnouncementCommand from "./AnnouncementCommand";
import CaptainCommand from "./CaptainCommand";
import IgnsCommand from "./IgnsCommand";
import LeaderboardsCommand from "./LeaderboardsCommand";
import HistoryCommand from "./HistoryCommand";
import RegisterCommand from "./RegisterCommand";
import StatsCommand from "./StatsCommand";
import TeamCommand from "./TeamCommand";
import RecoverGameCommand from "./RecoverGameCommand";
import FixGameCommand from "./FixGameCommand";
import TestCommand from "./TestCommand";
import CleanupCommand from "./CleanUpCommand";
import ScenarioCommand from "./ScenarioCommand";
import UnregisterCommand from "./UnregisterCommand";
import RegisteredCommand from "../commands/RegisteredCommand";
import RestartCommand from "../commands/RestartCommand";
import PlayerCommand from "../commands/PlayerCommand";
import WinnerCommand from "../commands/WinnerCommand";
import PerformanceCommand from "../commands/PerformanceCommand";
import MVPCommand from "../commands/MVPCommand";
import GameCommand from "../commands/GameCommand";
import GameRequestCommand from "./GameRequestCommand";
import MissingCommand from "../commands/MissingCommand";
import CaptainNominateCommand from "../commands/CaptainNominate";
import TeamlessCommand from "../commands/TeamlessCommand";
import PlanCommand from "../commands/PlanCommand";
import MassRegisterCommand from "../commands/MassRegisterCommand";
import PunishCommand from "../commands/PunishCommand";
import PunishedCommand from "../commands/PunishedCommand";
import ModCheckCommand from "../commands/ModCheckCommand";
import TimestampCommand from "../commands/TimeStampCommand";
import VerifyCommand from "../commands/VerifyCommand";
import ClassbanCommand from "../commands/ClassbanCommand";
import SeasonCommand from "../commands/SeasonCommand";
import UsernameCommand from "../commands/UsernameCommand";
import NameHistoryCommand from "./NameHistoryCommand";
import ShotbowCommand from "./ShotbowCommand";
import ForfeitCommand from "../commands/ForfeitCommand";
import MapsCommand from "../commands/MapsCommand";
import CoinflipCommand from "../commands/CoinflipCommand";
import NicknameCommand from "../commands/NicknameCommand";
import HelpCommand from "../commands/HelpCommand";
import SpectateCommand from "../commands/SpectateCommand";
import WebsiteCommand from "../commands/WebsiteCommand";
import WikiCommand from "../commands/WikiCommand";
import ProfileCommand from "../commands/ProfileCommand";
import ProfileEditCommand from "../commands/ProfileEditCommand";
import { PlayerNavigation } from "./PlayerNavigation";
import { PlayerContextCommand } from "./PlayerContextCommands";
import TitlesCommand from "../commands/TitlesCommand";
import TitleCommand from "../commands/TitleCommand";
import ScriptsCommand from "../commands/ScriptsCommand";
import SeasonRecapCommand from "../commands/SeasonRecapCommand";
import WrappedCommand from "../commands/WrappedCommand";
import VcCommand from "../commands/VcCommand";
import TierListCommand from "../commands/TierListCommand";
import CaptainPlanDMManager from "../logic/CaptainPlanDMManager";
import { InteractionGuard } from "../util/InteractionGuard";
import {
  isUnknownInteraction,
  discordErrorCode,
} from "../util/DiscordFailures";
import { GameRecoveryCoordinator } from "../logic/ActiveGameRecovery";
import {
  commandType,
  requiresGuild,
  serializeCommand,
} from "./CommandContexts";
import {
  isRecoveryIndependentRoute,
  resolveComponentRoute,
  replyStaleControl,
} from "../util/InteractionRoutes";
import { commandAuditLog } from "../util/CommandAuditLog";
import {
  isScenarioInteraction,
  routeScenarioInteraction,
} from "../logic/scenarios/ScenarioInteractionRouter";

export class CommandHandler {
  commands: Command[] = [];
  askCommand = new AskCommand();
  signCommand = new SignCommand();

  //todo: just make these singletons.
  captainPlanDMManager = new CaptainPlanDMManager();
  announcementCommand = new AnnouncementCommand();
  ignsCommand = new IgnsCommand();
  leaderboardsCommand = new LeaderboardsCommand();
  historyCommand = new HistoryCommand();
  statsCommand = new StatsCommand();
  teamCommand = new TeamCommand();
  eventCommand = new EventCommand((input) =>
    this.teamCommand.startEventDraft(input)
  );
  eventGameCommand = new EventGameCommand();
  recoverGameCommand = new RecoverGameCommand(this.announcementCommand);
  fixGameCommand = new FixGameCommand(this.teamCommand);
  needCommand = new NeedCommand(this.teamCommand, this.captainPlanDMManager);
  captainCommand = new CaptainCommand(this.teamCommand);
  testCommand = new TestCommand();
  cleanupCommand = new CleanupCommand();
  scenarioCommand = new ScenarioCommand();
  registeredCommand = new RegisteredCommand();
  registerCommand = new RegisterCommand(this.teamCommand);
  unregisterCommand = new UnregisterCommand(this.teamCommand);
  restartCommand = new RestartCommand();
  playerCommand = new PlayerCommand(this.captainPlanDMManager);
  winnerCommand = new WinnerCommand();
  performanceCommand = new PerformanceCommand();
  MVPCommand = new MVPCommand();
  gameCommand = new GameCommand(this.captainPlanDMManager);
  gameRequestCommand = new GameRequestCommand();
  missingCommand = new MissingCommand();
  captainNominateCommand = new CaptainNominateCommand();
  teamlessCommand = new TeamlessCommand();
  planCommand = new PlanCommand();
  massRegisterCommand = new MassRegisterCommand();
  punishCommand = new PunishCommand();
  punishedCommand = new PunishedCommand();
  modCheckCommand = new ModCheckCommand();
  timestampCommand = new TimestampCommand();
  verifyCommand = new VerifyCommand();
  classbanCommand = new ClassbanCommand();
  seasonCommand = new SeasonCommand();
  usernameCommand = new UsernameCommand();
  nameHistoryCommand = new NameHistoryCommand();
  shotbowCommand = new ShotbowCommand();
  forfeitCommand = new ForfeitCommand();
  mapsCommand = new MapsCommand();
  coinflipCommand = new CoinflipCommand();
  nicknameCommand = new NicknameCommand();
  helpCommand = new HelpCommand(() => this.commands);
  spectateCommand = new SpectateCommand();
  websiteCommand = new WebsiteCommand();
  wikiCommand = new WikiCommand();
  profileEditCommand = new ProfileEditCommand();
  titlesCommand = new TitlesCommand();
  wrappedCommand = new WrappedCommand();
  profileCommand = new ProfileCommand(
    new PlayerNavigation(
      this.statsCommand,
      this.historyCommand,
      this.leaderboardsCommand,
      this.profileEditCommand,
      this.titlesCommand,
      this.wrappedCommand,
      this.seasonCommand
    )
  );
  profileContextCommand = new PlayerContextCommand(
    "View player profile",
    "View a linked player profile",
    (interaction, target) => this.profileCommand.open(interaction, target)
  );
  reviewContextCommand = new PlayerContextCommand(
    "Review player",
    "Privately review a linked player",
    (interaction, target) => this.modCheckCommand.open(interaction, target)
  );
  titleCommand = new TitleCommand();
  scriptsCommand = new ScriptsCommand();
  seasonRecapCommand = new SeasonRecapCommand();
  vcCommand = new VcCommand();
  tierListCommand = new TierListCommand();

  private readonly interactionGuard = new InteractionGuard();

  public loadCommands() {
    this.commands = [
      this.askCommand,
      this.eventCommand,
      this.eventGameCommand,
      this.signCommand,
      this.announcementCommand,
      this.ignsCommand,
      this.leaderboardsCommand,
      this.historyCommand,
      this.registerCommand,
      this.needCommand,
      this.statsCommand,
      this.teamCommand,
      this.recoverGameCommand,
      this.fixGameCommand,
      this.captainCommand,
      this.testCommand,
      this.cleanupCommand,
      this.scenarioCommand,
      this.registeredCommand,
      this.unregisterCommand,
      this.restartCommand,
      this.playerCommand,
      this.winnerCommand,
      this.performanceCommand,
      this.MVPCommand,
      this.gameCommand,
      this.gameRequestCommand,
      this.missingCommand,
      this.captainNominateCommand,
      this.teamlessCommand,
      this.planCommand,
      this.massRegisterCommand,
      this.punishCommand,
      this.punishedCommand,
      this.modCheckCommand,
      this.timestampCommand,
      this.verifyCommand,
      this.classbanCommand,
      this.seasonCommand,
      this.usernameCommand,
      this.nameHistoryCommand,
      this.shotbowCommand,
      this.forfeitCommand,
      this.mapsCommand,
      this.coinflipCommand,
      this.nicknameCommand,
      this.helpCommand,
      this.spectateCommand,
      this.websiteCommand,
      this.wikiCommand,
      this.profileCommand,
      this.profileEditCommand,
      this.profileContextCommand,
      this.reviewContextCommand,
      this.titlesCommand,
      this.titleCommand,
      this.scriptsCommand,
      this.seasonRecapCommand,
      this.wrappedCommand,
      this.vcCommand,
      this.tierListCommand,
    ];
  }

  public async handleInteraction(interaction: Interaction) {
    const restart =
      (interaction.isChatInputCommand() &&
        interaction.commandName === "restart") ||
      (interaction.isButton() &&
        interaction.customId.startsWith("confirm_restart"));
    const eventInteraction =
      (interaction.isChatInputCommand() &&
        ["event", "event-game", "sign"].includes(interaction.commandName)) ||
      (interaction.isAutocomplete() &&
        ["event", "event-game"].includes(interaction.commandName)) ||
      ((interaction.isButton() ||
        interaction.isStringSelectMenu() ||
        interaction.isModalSubmit()) &&
        (interaction.customId.startsWith("sign_") ||
          interaction.customId.startsWith("event_")));
    // Recovery confirmation owns an exclusive barrier; do not count its own interaction
    // among the operations it must wait to drain.
    const discordRecoveryInteraction =
      (interaction.isChatInputCommand() &&
        interaction.commandName === "recover-game") ||
      (interaction.isButton() &&
        interaction.customId.startsWith("recover-game-"));
    // Fix-game confirmations own a synchronous idle boundary and must not
    // count themselves as a normal operation. Previews remain normal operations.
    const fixConfirmation =
      interaction.isButton() &&
      (interaction.customId.startsWith("fix-game-confirm:") ||
        interaction.customId.startsWith("fix-game-cancel:"));
    const componentRoute = resolveComponentRoute(this.commands, interaction);
    const independentRoute = isRecoveryIndependentRoute(
      componentRoute,
      interaction
    );
    const done =
      restart ||
      eventInteraction ||
      discordRecoveryInteraction ||
      fixConfirmation ||
      independentRoute
        ? () => {}
        : GameRecoveryCoordinator.enterOperation();
    if (!done) {
      try {
        if (interaction.isAutocomplete()) {
          if (!interaction.responded) await interaction.respond([]);
        } else if (interaction.isRepliable()) {
          await interaction.reply({
            content:
              GameRecoveryCoordinator.getBlockReason() ??
              "Game recovery is in progress.",
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
        }
      } catch (error) {
        console.warn(
          `Failed to acknowledge blocked interaction code=${discordErrorCode(error) ?? "other"}`
        );
      }
      return;
    }
    try {
      // Sign forms enforce their own user-bound session throttle so normal
      // multi-step navigation does not exhaust the generic command limiter.
      const signComponent =
        (interaction.isButton() ||
          interaction.isStringSelectMenu() ||
          interaction.isModalSubmit()) &&
        interaction.customId.startsWith("sign_");
      // Valid leaderboard and history navigation have their own short, session-bound
      // throttle. Keep the generic limiter for slash commands and stale/foreign buttons.
      const ownedNavigation =
        interaction.isButton() &&
        (this.leaderboardsCommand.isOwnedNavigation(interaction) ||
          this.historyCommand.isOwnedNavigation(interaction) ||
          componentRoute?.isOwnedNavigationControl?.(interaction));
      if (
        !signComponent &&
        !ownedNavigation &&
        !(await this.interactionGuard.checkRateLimit(interaction))
      ) {
        return;
      }
      if (!(await this.interactionGuard.checkInputSafety(interaction))) {
        return;
      }
      if (
        (interaction.isButton() ||
          interaction.isStringSelectMenu() ||
          interaction.isUserSelectMenu?.() ||
          interaction.isModalSubmit()) &&
        isScenarioInteraction(interaction)
      ) {
        await routeScenarioInteraction(interaction);
        return;
      }
      if (interaction.isChatInputCommand()) {
        const chatInteraction = interaction;
        const command = this.commands.find(
          (cmd) =>
            cmd.name === chatInteraction.commandName &&
            commandType(cmd) === ApplicationCommandType.ChatInput
        );

        if (command) {
          if (
            requiresGuild(command) &&
            !chatInteraction.guildId &&
            !chatInteraction.guild
          ) {
            await chatInteraction.reply("Use this command in the server.");
            return;
          }
          // Include supplied values (and nested subcommand paths), but never
          // resolved Discord objects, recognisable credentials or raw multiline text.
          if (
            chatInteraction.commandName !== "ask" &&
            chatInteraction.commandName !== "modcheck"
          )
            console.log(
              commandAuditLog(
                chatInteraction.user.tag,
                chatInteraction.commandName,
                chatInteraction.commandName === "plan"
                  ? []
                  : chatInteraction.options.data
              )
            );

          await command.execute(chatInteraction);
        }
      } else if (
        interaction.isMessageContextMenuCommand() ||
        interaction.isUserContextMenuCommand?.()
      ) {
        const command = this.commands.find(
          (cmd) =>
            cmd.name === interaction.commandName &&
            commandType(cmd) === interaction.commandType
        );
        if (command) {
          if (
            requiresGuild(command) &&
            !interaction.guildId &&
            !interaction.guild
          ) {
            await interaction.reply({
              content: "Use this command in the server.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          if (interaction.commandName !== "Review player")
            console.log(
              commandAuditLog(interaction.user.tag, interaction.commandName, [
                { name: "targetId", value: interaction.targetId },
              ])
            );
          await command.execute(interaction);
        }
      } else if (interaction.isAutocomplete()) {
        const command = this.commands.find(
          (cmd) =>
            cmd.name === interaction.commandName &&
            commandType(cmd) === ApplicationCommandType.ChatInput
        );
        if (
          !command?.handleAutocomplete ||
          (requiresGuild(command) && !interaction.guildId && !interaction.guild)
        ) {
          await interaction.respond([]);
        } else {
          await command.handleAutocomplete(interaction);
          if (interaction.responded === false) await interaction.respond([]);
        }
      } else if (
        interaction.isButton() ||
        interaction.isStringSelectMenu() ||
        interaction.isUserSelectMenu?.() ||
        interaction.isModalSubmit()
      ) {
        if (
          componentRoute &&
          requiresGuild(componentRoute) &&
          !interaction.guildId &&
          !interaction.guild &&
          interaction.customId.startsWith("ux:")
        ) {
          await replyStaleControl(interaction);
          return;
        }
        if (interaction.isButton() && componentRoute?.handleButtonPress)
          await componentRoute.handleButtonPress(interaction);
        else if (
          interaction.isStringSelectMenu() &&
          componentRoute?.handleSelectMenu
        )
          await componentRoute.handleSelectMenu(interaction);
        else if (
          interaction.isUserSelectMenu?.() &&
          componentRoute?.handleUserSelectMenu
        )
          await componentRoute.handleUserSelectMenu(interaction);
        else if (
          interaction.isModalSubmit() &&
          componentRoute?.handleModalSubmit
        )
          await componentRoute.handleModalSubmit(interaction);
        else if (interaction.customId.startsWith("ux:"))
          await replyStaleControl(interaction);
      }
    } catch (error: unknown) {
      // Never print requestBody: interaction tokens can be embedded in it.
      console.error(
        `Interaction failed command=${"commandName" in interaction ? interaction.commandName : "component"} guild=${interaction.guildId ?? "dm"} code=${discordErrorCode(error) ?? "other"}`,
        // Error messages can contain private plan data or Discord request details.
        error instanceof Error ? error.name : "Non-error rejection"
      );
      // An expired or already-acknowledged callback cannot safely be replayed.
      if (isUnknownInteraction(error) || discordErrorCode(error) === 40060)
        return;
      if (interaction.isAutocomplete()) {
        if (!interaction.responded) {
          try {
            await interaction.respond([]);
          } catch (replyError) {
            console.warn(
              `Autocomplete response failed code=${discordErrorCode(replyError) ?? "other"}`
            );
          }
        }
        return;
      }
      if (!interaction.isRepliable()) return;

      try {
        const content =
          "The command encountered an error. Some changes may already have been applied; check the current state before retrying.";
        if (interaction.deferred || interaction.replied) {
          // Component deferUpdate/update acknowledges the source message, not
          // a new response. Never overwrite a shared panel with a generic error.
          if (
            interaction.isButton() ||
            interaction.isStringSelectMenu() ||
            interaction.isUserSelectMenu?.() ||
            interaction.isModalSubmit() ||
            interaction.replied
          ) {
            await interaction.followUp({
              content,
              flags: MessageFlags.Ephemeral,
              allowedMentions: { parse: [] },
            });
          } else {
            await interaction.editReply({
              content,
              allowedMentions: { parse: [] },
            });
          }
        } else {
          await interaction.reply({
            content,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
        }
      } catch (replyError) {
        if (!isUnknownInteraction(replyError)) {
          console.error(
            `Error response failed code=${discordErrorCode(replyError) ?? "other"}`
          );
        } else {
          console.warn("Interaction expired before error response (10062)");
        }
      }
    } finally {
      done();
    }
  }

  public async registerCommands() {
    const config = ConfigManager.getConfig();
    const rest = new REST({ version: "10" }).setToken(
      process.env.BOT_TOKEN as string
    );
    const appId = process.env.APP_ID as string;

    try {
      const commandsData = this.commands.map((cmd) =>
        serializeCommand(cmd, config.dev.enabled)
      );
      // Validate the complete payload before either scope is changed, including
      // the development-mode global command clear.
      validateCommandSizes(commandsData);
      if (config.dev.enabled) {
        console.log(
          "Dev mode: clearing global commands and registering guild commands."
        );

        await rest.put(Routes.applicationCommands(appId), { body: [] });

        await rest.put(
          Routes.applicationGuildCommands(appId, config.dev.guildId),
          { body: commandsData }
        );

        console.log(
          `Successfully registered commands to dev guild: ${config.dev.guildId}`
        );
      } else {
        console.log("Prod mode: registering global application (/) commands.");

        await rest.put(Routes.applicationCommands(appId), {
          body: commandsData,
        });

        console.log("Successfully reloaded global application (/) commands.");

        await rest.put(
          Routes.applicationGuildCommands(appId, config.dev.guildId),
          { body: [] }
        );
      }
    } catch (error) {
      console.error(
        "Failed to register commands: ",
        error instanceof Error ? error.message : String(error)
      );
    }
  }
}
