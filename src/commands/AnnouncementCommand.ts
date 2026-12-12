import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  Message,
  ButtonInteraction,
  ButtonBuilder,
  ActionRowBuilder,
  ButtonStyle,
  SlashCommandSubcommandsOnlyBuilder,
  Guild,
  MessageFlags,
  AutocompleteInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import { readFileSync } from "fs";
import { randomUUID } from "crypto";
import TeamCommand from "./TeamCommand";
import { registrationButton } from "./RegisterCommand";
import { unregisterButton } from "./UnregisterCommand";
import path from "path";
import { Command } from "../commands/CommandInterface.js";
import { AnniClass, AnniMap, SeasonType } from "@prisma/client";
import { prettifyName, randomEnum, formatTimestamp } from "../util/Utils.js";
import {
  announcementClassChoices,
  announcementMapChoices,
  parseAnnouncementTime,
} from "../util/AnnouncementOptions";
import { announcementEmbed } from "../util/AnnouncementEmbed";
import { Channels } from "../Channels";
import { CurrentGameManager } from "../logic/CurrentGameManager";
import { normalPickingCleanupChannels } from "../logic/EventPickingOwnership";
import { ConfigManager } from "../ConfigManager";
import { activateFeed } from "../logic/gameFeed/ActivateFeed";
import { addRegisteredPlayersFeed } from "../logic/gameFeed/RegisteredGameFeed";
import { addTeamsGameFeed } from "../logic/gameFeed/TeamsGameFeed";
import { GameInstance, ModifierMode } from "../database/GameInstance";
import { DiscordUtil } from "../util/DiscordUtil";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { MatchRecoveryGate } from "../logic/MatchRecoveryGate";
import { ModifierSelector } from "../logic/ModifierSelector";
import { SeasonService } from "../database/SeasonService";
import { scenarioRegistry } from "../logic/scenarios/ScenarioRegistry";
import {
  announcementScenarioEmbeds,
  publishScenarioInformation,
} from "../logic/scenarios/ScenarioAnnouncementInformation";
import {
  GameChannelPreflight,
  formatGameChannelPreflight,
} from "../util/GameChannelPreflight";

interface CustomModifierSession {
  choices: Record<string, string>;
  selectedCategory?: string;
  previewMessage: Message;
  revision: number;
  id: string;
}

export default class AnnouncementCommand implements Command {
  public data: SlashCommandSubcommandsOnlyBuilder;
  public name: string = "announce";
  public description: string = "Create a game announcement";
  public buttonIds: string[] = [
    "announcement-confirm-ping",
    "announcement-confirm-noping",
    "announcement-cancel",
    "announcement-edit-time",
    "announcement-edit-map",
    "announcement-edit-banned-classes",
    "announcement-edit-modifiers",
    "announcement-open-custom-modifiers",
    "announcement-custom-save",
    "announcement-custom-reset",
    "announcement-custom-cancel",
  ];
  public selectMenuIds: string[] = [
    "announcement-custom-category",
    "announcement-custom-value",
  ];

  private get announcementPreviewMessage() {
    return GameInstance.getInstance().announcementPreviewMessage;
  }
  private set announcementPreviewMessage(message: Message | undefined) {
    GameInstance.getInstance().announcementPreviewMessage = message;
  }
  private get announcementMessage() {
    return GameInstance.getInstance().announcementMessage;
  }
  private set announcementMessage(message: Message | undefined) {
    GameInstance.getInstance().announcementMessage = message;
  }

  private isCurrentAnnouncementMessage(
    interaction: ButtonInteraction
  ): boolean {
    const message = interaction.message;
    return (
      !!message &&
      [this.announcementPreviewMessage, this.announcementMessage].some(
        (current) =>
          !!current &&
          (current === message || (!!current.id && current.id === message.id))
      )
    );
  }

  private async runLifecycleOperation<T>(
    operation: () => Promise<T>
  ): Promise<T> {
    return TeamCommand.instance
      ? TeamCommand.instance.runRosterOperation(operation)
      : operation();
  }

  /** Reattach the original Discord-owned message; never announce or ping again. */
  public attachRecoveredAnnouncementMessage(message: Message<boolean>): void {
    this.announcementMessage = message;
  }
  private static readonly namesPath = path.resolve(
    process.cwd(),
    "organisers-hosts.json"
  );
  private static readonly maxAutoResults = 25;
  private initialBannedClasses: AnniClass[] = [];
  private readonly modifierSelector = new ModifierSelector();
  private readonly customModifierSessions = new Map<
    string,
    CustomModifierSession
  >();
  private customModifierRevision = 0;

  constructor() {
    this.data = new SlashCommandBuilder()
      .setName(this.name)
      .setDescription(this.description)
      .addSubcommand((subcommand) => {
        return (
          subcommand
            .setName("start")
            .setDescription("Start an announcement")
            .addStringOption((option) =>
              option.setName("when").setDescription("Date").setRequired(true)
            )
            .addStringOption((o) =>
              o
                .setName("modifiers")
                .setDescription("Choose how game modifiers are configured")
                .setRequired(true)
                .addChoices(
                  { name: "Custom", value: "custom" },
                  { name: "Randomised", value: "randomised" },
                  { name: "Default", value: "default" },
                  { name: "None", value: "none" }
                )
            )
            // .addStringOption((option) =>
            //   option
            //     .setName("minerushing")
            //     .setDescription("Minerushing? (poll/yes/no)")
            //     .setRequired(true)
            //     .addChoices(
            //       { name: "Yes", value: "yes" },
            //       { name: "No", value: "no" },
            //       { name: "Poll", value: "poll" }
            //     )
            // )
            .addStringOption((option) =>
              option
                .setName("banned_classes")
                .setDescription(
                  "Banned classes separated by a comma, or 'none' for none."
                )
                .setRequired(true)
                .setAutocomplete(true)
            )
            .addStringOption((option) =>
              option
                .setName("map")
                .setDescription("Map? (poll <maps>/random/<map>)")
                .setRequired(true)
                .setAutocomplete(true)
            )
            .addStringOption((option) =>
              option
                .setName("organiser")
                .setDescription("Organiser name (select or type)")
                .setRequired(true)
                .setAutocomplete(true)
            )
            .addStringOption((option) =>
              option
                .setName("host")
                .setDescription("Host name (select or type)")
                .setRequired(true)
                .setAutocomplete(true)
            )
            .addStringOption((option) =>
              option
                .setName("doubleelo")
                .setDescription("Enable double elo for this game? (yes/no)")
                .setRequired(false)
                .addChoices(
                  { name: "Yes", value: "yes" },
                  { name: "No", value: "no" }
                )
            )
            .addBooleanOption((option) =>
              option
                .setName("no_elo")
                .setDescription(
                  "Explicitly make the game unrated (default: No)"
                )
                .setRequired(false)
            )
            .addStringOption((option) =>
              option
                .setName("scenario")
                .setDescription("Optional game scenario (default: None)")
                .setRequired(false)
                .addChoices(
                  { name: "None", value: "none" },
                  ...scenarioRegistry
                    .available()
                    .slice(0, 24)
                    .map((s) => ({ name: s.name, value: s.id }))
                )
            )
        );
      })
      .addSubcommand((subcommand) => {
        return subcommand
          .setName("check")
          .setDescription(
            "Check channel access and game setup before announcing."
          );
      })
      .addSubcommand((subcommand) => {
        return subcommand
          .setName("cancel")
          .setDescription("Cancels the current announcement.");
      });
  }

  private getMap(mapOption: string) {
    if (mapOption.startsWith("poll ")) {
      const rest = mapOption
        .substring(5)
        .toUpperCase()
        .split(",")
        .map((v) => v.trim())
        .map((v) => v.split(" ").join(""));

      for (const element of rest) {
        if (!Object.values(AnniMap).includes(element as AnniMap)) {
          return {
            error: `Map '${element}' not recognized.`,
          };
        }
      }

      return {
        error: false,
        chooseMapType: "vote",
        maps: rest as AnniMap[],
      } as const;
    } else if (mapOption === "random") {
      return {
        error: false,
        chooseMapType: "random",
        map: randomEnum(AnniMap),
      } as const;
    } else {
      const enumMapName = mapOption.toUpperCase().trim().split(" ").join("");

      if ((Object.values(AnniMap) as string[]).includes(enumMapName)) {
        return {
          error: false,
          chooseMapType: "specific",
          map: enumMapName as AnniMap,
        } as const;
      } else {
        return {
          error: `Map "${mapOption}" not recognized`,
        } as const;
      }
    }
  }

  private getBannedClasses(bannedClassesOption: string) {
    if (bannedClassesOption === "none")
      return {
        error: false,
        bannedClasses: [] as AnniClass[],
      } as const;

    const kits = bannedClassesOption
      .toUpperCase()
      .split(",")
      .map((v) => v.trim());

    for (const element of kits) {
      if (!Object.values(AnniClass).includes(element as AnniClass)) {
        return {
          error: `Class '${element}' not recognized.`,
        } as const;
      }
    }

    return {
      error: false,
      bannedClasses: kits as AnniClass[],
    } as const;
  }

  //todo: really bad function naming and separation of tasks.
  private async setBannedClasses(interaction: ChatInputCommandInteraction) {
    const bannedClassesOption = interaction.options.getString(
      "banned_classes",
      true
    );
    const bannedClasses = this.getBannedClasses(bannedClassesOption);

    if (!bannedClasses.error) {
      CurrentGameManager.getCurrentGame().settings.organiserBannedClasses =
        bannedClasses.bannedClasses;
    } else {
      await interaction.editReply(bannedClasses.error);
      return false;
    }
    return true;
  }

  private async setMap(interaction: ChatInputCommandInteraction) {
    const mapOption = interaction.options.getString("map", true);
    const chosenMap = this.getMap(mapOption);

    if (chosenMap.error) {
      await interaction.editReply(chosenMap.error);
      return false;
    } else {
      switch (chosenMap.chooseMapType) {
        case "vote":
          CurrentGameManager.getCurrentGame().startMapVote(chosenMap.maps);
          break;
        case "random":
        case "specific":
          CurrentGameManager.getCurrentGame().setMap(chosenMap.map);
      }
      return true;
    }
  }

  private async setDate(interaction: ChatInputCommandInteraction) {
    const whenOption = interaction.options.getString("when", true);

    const date = parseAnnouncementTime(whenOption);

    if (!date) {
      await interaction.editReply(
        "Date could not be deduced. Please try again"
      );
      return false;
    }

    date.setSeconds(0);

    CurrentGameManager.getCurrentGame().startTime = date;

    return true;
  }

  private async setMinerushing(interaction: ChatInputCommandInteraction) {
    const minerushingOption = interaction.options.getString(
      "minerushing",
      true
    );
    const game = CurrentGameManager.getCurrentGame();

    if (minerushingOption === "poll") {
      game.startMinerushVote();
    } else if (minerushingOption.toLowerCase() === "yes") {
      game.setMinerushing(true);
    } else if (minerushingOption.toLowerCase() === "no") {
      game.setMinerushing(false);
    } else {
      game.setMinerushing(false);
      if (!interaction.deferred && !interaction.replied) {
        await interaction.reply(
          `Minerushing option '${minerushingOption}' unrecognized.`
        );
      } else {
        console.warn(
          `Attempted to reply with an unrecognised minerushing option '${minerushingOption}' but the interaction was already replied to or deferred.`
        );
      }
      return false;
    }
    return true;
  }

  private async handleAnnouncementStart(
    interaction: ChatInputCommandInteraction
  ) {
    if (GameInstance.getInstance().announced) {
      await interaction.editReply(
        "A game is already announced. Finish or explicitly cancel it before starting another announcement."
      );
      return;
    }
    const organiser = interaction.options.getString("organiser");
    const host = interaction.options.getString("host");
    if (this.announcementPreviewMessage) {
      await interaction.editReply(
        "An announcement preview already exists. Edit or cancel it first."
      );
      return;
    }

    const scenarioId = interaction.options.getString("scenario") ?? "none";
    const noElo =
      scenarioId === "the-impostors" ||
      (interaction.options.getBoolean("no_elo") ?? false);
    if (
      noElo &&
      interaction.options.getString("doubleelo")?.toLowerCase() === "yes"
    ) {
      await interaction.editReply(
        "No Elo and Double Elo cannot be enabled together. Choose one."
      );
      return;
    }
    const game = CurrentGameManager.getCurrentGame();
    try {
      game.scenarios.configure(scenarioId);
    } catch (error) {
      await interaction.editReply(
        error instanceof Error ? error.message : "Scenario is unavailable."
      );
      return;
    }
    game.organiserNoElo = noElo;
    game.noElo = noElo;

    this.customModifierSessions.clear();
    this.customModifierRevision += 1;

    if (!(await this.setMap(interaction))) {
      return;
    }

    if (!(await this.setDate(interaction))) {
      return;
    }

    if (!(await this.setBannedClasses(interaction))) {
      return;
    }

    this.initialBannedClasses = [
      ...CurrentGameManager.getCurrentGame().settings.organiserBannedClasses,
    ];

    // if (!this.setMinerushing(interaction)) {
    //   return;
    // }

    const rawModifiersOption = interaction.options
      .getString("modifiers", true)
      .toLowerCase();
    const modifiersOption: ModifierMode =
      rawModifiersOption === "yes"
        ? "randomised"
        : rawModifiersOption === "no"
          ? "default"
          : (rawModifiersOption as ModifierMode);
    this.configureModifierMode(modifiersOption);

    const doubleEloOption = interaction.options
      .getString("doubleelo")
      ?.toLowerCase();
    const activeSeason = await SeasonService.requireActiveSeason();
    const relaxed = activeSeason.type === SeasonType.RELAXED;
    const doubleElo = doubleEloOption === "yes" && !relaxed;
    CurrentGameManager.getCurrentGame().isDoubleElo = doubleElo;
    CurrentGameManager.getCurrentGame().isRelaxedSeason = relaxed;

    const embed = this.createGameAnnouncementEmbed(true, organiser, host);

    GameInstance.getInstance().organiser = organiser;
    GameInstance.getInstance().host = host;

    this.announcementPreviewMessage = await interaction.editReply(embed);
  }

  private resetModifierDerivedState(): void {
    const game = GameInstance.getInstance();
    game.settings.organiserBannedClasses = [...this.initialBannedClasses];
    game.settings.sharedCaptainBannedClasses = [];
    game.settings.nonSharedCaptainBannedClasses = { RED: [], BLUE: [] };
    game.settings.delayedBan = 0;
    game.pickOtherTeamsSupportRoles = false;
    game.classBanMode = null;
    game.setClassBanLimit(0);
  }

  private configureModifierMode(mode: ModifierMode): void {
    const game = GameInstance.getInstance();
    game.modifierMode = mode;
    this.resetModifierDerivedState();

    switch (mode) {
      case "randomised":
        ModifierSelector.runSelection();
        break;
      case "default":
        ModifierSelector.applySelection([]);
        game.classBanMode = "shared";
        game.setClassBanLimit(2);
        break;
      case "custom":
        ModifierSelector.applySelection([]);
        break;
      case "none":
        ModifierSelector.applySelection([]);
        break;
    }
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = interaction.guild?.members.cache.get(interaction.user.id);
    const hasPermission = PermissionsUtil.hasRole(member, "organiserRole");

    if (!hasPermission) {
      await interaction.reply({
        content:
          "You do not have permission to use this command. Only organisers can execute it.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const subcommand = interaction.options.getSubcommand(true);
    if (subcommand === "check") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const report = await GameChannelPreflight.run(interaction.guild!);
        await interaction.editReply(formatGameChannelPreflight(report));
      } catch (error) {
        console.error("Channel pre-flight failed:", error);
        await interaction.editReply(
          "Could not complete the pre-flight check; Discord permissions could not be verified."
        );
      }
      return;
    }

    const blocked = MatchRecoveryGate.getBlockReason();
    if (blocked) {
      await interaction.reply({
        content: `Cannot change game announcement while match recovery requires an organiser: ${blocked}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    switch (subcommand) {
      case "start": {
        await interaction.deferReply();
        await this.runLifecycleOperation(async () => {
          const game = GameInstance.getInstance();
          try {
            await this.handleAnnouncementStart(interaction);
          } finally {
            if (!game.announced && !game.announcementPreviewMessage)
              game.reset();
          }
        });
        break;
      }
      case "cancel": {
        const token = GameInstance.getInstance().getLifecycleToken();
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const cancelled = await CurrentGameManager.cancelCurrentGame(
          interaction.guild!,
          token
        );
        await interaction.editReply(
          cancelled
            ? "Cancelled announcement."
            : "The game changed or has already started. Use the normal game end and shutdown commands for a played game."
        );
        break;
      }
    }
  }

  private async handleAnnouncementConfirm(guild: Guild, ping: boolean) {
    // Message fetch failure after recovery must never turn an existing game
    // into a second announcement or repeat a role ping.
    if (GameInstance.getInstance().announced) {
      throw new Error(
        "An active game is already announced; duplicate announcement blocked."
      );
    }
    const blocked = MatchRecoveryGate.getBlockReason();
    if (blocked) throw new Error(`Cannot announce a new match: ${blocked}`);
    if (!Channels.announcements?.isSendable()) {
      throw new Error(
        "Announcement channel is not available for sending messages."
      );
    }

    const game = GameInstance.getInstance();
    const token = game.getLifecycleToken();
    const embed = await SeasonService.withGameAdmission((season) => {
      if (game.getLifecycleToken() !== token || game.announced)
        throw new Error(
          "The announcement changed while waiting for the season."
        );
      const relaxed = season.type === SeasonType.RELAXED;
      if (game.isRelaxedSeason !== relaxed)
        throw new Error(
          "The season rating rules changed. Cancel and recreate the announcement preview before confirming."
        );
      const currentEmbed = this.createGameAnnouncementEmbed(false).embeds?.[0];
      game.beginConfirmedAnnouncement();
      return currentEmbed;
    });
    const announcedAt = Date.now();
    const lifecycle = GameInstance.getInstance().getLifecycleToken();
    console.info(`event=game.announcement game=${lifecycle} outcome=started`);
    this.customModifierSessions.clear();

    this.announcementMessage = await Channels.announcements.send({
      embeds: [embed],
    });

    const notifyRoleId = ConfigManager.getConfig().roles.gameNotify;
    if (ping && notifyRoleId) {
      GameInstance.getInstance().announcementPingMessage =
        (await Channels.announcements.send({
          content: `<@&${notifyRoleId}> New game announced! ⬆️`,
          allowedMentions: { roles: [notifyRoleId] },
        })) as Message<boolean>;
    }

    if (Channels.registration.isTextBased()) {
      const game = GameInstance.getInstance();
      const scenario = game.scenarios.definition;
      await Channels.registration.send({
        content:
          "**🎉 A new Friendly Wars game has been announced!**\n" +
          "Click **Register** to join or **Unregister** if you can no longer play. You can also use `/register` or `/unregister`." +
          (scenario ? `\n**${scenario.name}:** ${scenario.description}` : ""),
        components: [
          registrationButton(lifecycle).addComponents(
            unregisterButton(lifecycle)
          ),
        ],
      });
    }

    const config = ConfigManager.getConfig();
    const chatChannelIds = [config.channels.gameFeed];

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
      console.error("Failed to clean up game-feed while announcing:", error);
    }
    await activateFeed(Channels.gameFeed, addRegisteredPlayersFeed);
    await activateFeed(Channels.gameFeed, addTeamsGameFeed);
    await publishScenarioInformation(GameInstance.getInstance(), embed);

    await CurrentGameManager.getCurrentGame().announce();
    await GameInstance.getInstance().scenarios.onAnnounced();

    CurrentGameManager.scheduleClassBanTimers();
    CurrentGameManager.scheduleCaptainTimers(guild);

    if (this.announcementPreviewMessage) {
      await this.announcementPreviewMessage.edit({
        embeds: this.createGameAnnouncementEmbed(false).embeds,
        components: this.getEditComponents(true),
      });
    }
    console.info(
      `event=game.announcement game=${lifecycle} outcome=succeeded duration_ms=${Date.now() - announcedAt}`
    );
  }

  private async confirmWithPreflight(
    interaction: ButtonInteraction,
    ping: boolean
  ): Promise<void> {
    if (!this.isOrganiserInteraction(interaction)) {
      await interaction.editReply(
        "Only organisers can confirm an announcement."
      );
      return;
    }
    // Channel permission audits are advisory. Even an unavailable audit
    // must not prevent organisers from confirming their announcement.
    let preflightNotice: string;
    try {
      const report = await GameChannelPreflight.run(interaction.guild!);
      preflightNotice = report.issues.length
        ? `\n\n${formatGameChannelPreflight(report)}`
        : "";
      if (!report.issues.length) {
        console.info(
          `Announcement pre-flight passed (${report.checked} channels checked).`
        );
      }
    } catch (error) {
      console.error("Announcement pre-flight could not complete:", error);
      preflightNotice =
        "\n\n⚠️ Pre-flight could not complete. Please check channel and role permissions manually or run /announce check.";
    }

    try {
      const confirmed = await this.runLifecycleOperation(async () => {
        if (
          !this.isCurrentAnnouncementMessage(interaction) ||
          GameInstance.getInstance().announced
        )
          return false;
        await this.handleAnnouncementConfirm(interaction.guild!, ping);
        return true;
      });
      if (!confirmed) {
        await interaction.editReply(
          "This announcement has already been confirmed or is no longer active."
        );
        return;
      }
      await interaction.editReply(
        `✅ Announcement sent${ping && ConfigManager.getConfig().roles.gameNotify ? " and players notified" : ""}!${preflightNotice}${this.preparationNotice()}`
      );
    } catch (error) {
      console.error("Announcement confirmation failed:", error);
      await interaction.editReply(
        GameInstance.getInstance().announced
          ? "Announcement may be partially published. Inspect the current game and bot logs before attempting any further action; do not retry the same confirmation."
          : error instanceof Error &&
              error.message ===
                "The season rating rules changed. Cancel and recreate the announcement preview before confirming."
            ? error.message
            : "Could not send the announcement. No permission changes were made; check the bot logs."
      );
    }
  }

  private getEditComponents(isConfirmed: boolean) {
    const modifierMode = GameInstance.getInstance().modifierMode;
    const confirmPingButton = new ButtonBuilder()
      .setCustomId("announcement-confirm-ping")
      .setLabel("✅ Announce & Ping")
      .setStyle(ButtonStyle.Success)
      .setDisabled(isConfirmed);

    const confirmNoPingButton = new ButtonBuilder()
      .setCustomId("announcement-confirm-noping")
      .setLabel("✅ Announce Silently")
      .setStyle(ButtonStyle.Success)
      .setDisabled(isConfirmed);

    const cancelButton = new ButtonBuilder()
      .setCustomId("announcement-cancel")
      .setLabel("❌ Cancel")
      .setStyle(ButtonStyle.Danger);

    const editTimeButton = new ButtonBuilder()
      .setCustomId("announcement-edit-time")
      .setLabel("🕒 Edit Time")
      .setStyle(ButtonStyle.Secondary);

    const editMapButton = new ButtonBuilder()
      .setCustomId("announcement-edit-map")
      .setLabel("🗺️ Edit Map")
      .setStyle(ButtonStyle.Secondary);

    const editBannedClassesButton = new ButtonBuilder()
      .setCustomId("announcement-edit-banned-classes")
      .setLabel("🚫 Edit Banned Classes")
      .setStyle(ButtonStyle.Secondary);

    const rerollModifiersButton = new ButtonBuilder()
      .setCustomId("announcement-edit-modifiers")
      .setLabel("⚙️ Re-Roll Modifiers")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(isConfirmed);

    const customiseModifiersButton = new ButtonBuilder()
      .setCustomId("announcement-open-custom-modifiers")
      .setLabel("⚙️ Customise Modifiers")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(isConfirmed);

    const firstRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      confirmPingButton,
      confirmNoPingButton,
      cancelButton
    );

    const secondRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      editTimeButton,
      editMapButton,
      editBannedClassesButton
    );
    if (modifierMode === "randomised") {
      secondRow.addComponents(rerollModifiersButton);
    }
    secondRow.addComponents(customiseModifiersButton);

    return [firstRow, secondRow];
  }

  public async handleButtonPress(
    interaction: ButtonInteraction
  ): Promise<void> {
    if (!this.isOrganiserInteraction(interaction)) {
      await interaction.reply({
        content: "Only organisers can manage announcements.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (interaction.customId.startsWith("announcement-custom-")) {
      await this.handleCustomModifierButton(interaction);
      return;
    }
    if (!this.isCurrentAnnouncementMessage(interaction)) {
      await interaction.reply({
        content: "This announcement is no longer active.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (
      interaction.customId === "announcement-open-custom-modifiers" ||
      (interaction.customId === "announcement-edit-modifiers" &&
        GameInstance.getInstance().modifierMode === "custom")
    ) {
      await this.openCustomModifierEditor(interaction);
      return;
    }

    const isConfirmation =
      interaction.customId === "announcement-confirm-ping" ||
      interaction.customId === "announcement-confirm-noping";
    await interaction.deferReply(
      isConfirmation ? { flags: MessageFlags.Ephemeral } : {}
    );
    const blocked = MatchRecoveryGate.getBlockReason();
    if (blocked) {
      await interaction.editReply(
        `Game announcement is blocked pending operator recovery: ${blocked}`
      );
      return;
    }

    if (!this.isCurrentAnnouncementMessage(interaction)) {
      await interaction.editReply("This announcement is no longer active.");
      return;
    }
    const token = GameInstance.getInstance().getLifecycleToken();
    const isConfirmed = GameInstance.getInstance().announced;

    switch (interaction.customId) {
      case "announcement-cancel":
        if (CurrentGameManager.getCurrentGame().hasFinalizedPlayableTeams()) {
          await interaction.editReply(
            "This announcement can no longer be cancelled using this button because teams have been finalised. If the game hasn't started, use /announce cancel. For a played game, use the normal /game end and /game shutdown commands."
          );
          break;
        }
        if (
          await CurrentGameManager.cancelCurrentGame(interaction.guild!, token)
        ) {
          await interaction.editReply("Cancelled announcement.");
        } else {
          await interaction.editReply(
            "The game changed or has already started. Use the normal game end and shutdown commands for a played game."
          );
        }
        return;

      case "announcement-confirm-ping":
        if (!isConfirmed) {
          await this.confirmWithPreflight(interaction, true);
        } else {
          await interaction.editReply("The announcement is already confirmed.");
        }
        break;
      case "announcement-confirm-noping":
        if (!isConfirmed) {
          await this.confirmWithPreflight(interaction, false);
        } else {
          await interaction.editReply("The announcement is already confirmed.");
        }
        break;

      case "announcement-edit-time":
        await this.handleEditTime(interaction);
        break;

      case "announcement-edit-map":
        await this.handleEditMap(interaction);
        break;

      case "announcement-edit-banned-classes":
        await this.handleEditBannedClasses(interaction);
        break;

      case "announcement-edit-modifiers":
        if (isConfirmed) {
          await interaction.editReply(
            "Modifiers cannot be changed after announcing."
          );
          break;
        }
        if (GameInstance.getInstance().modifierMode !== "randomised") {
          await interaction.editReply(
            "This modifier mode does not have editable selections."
          );
          break;
        }
        await this.runLifecycleOperation(async () => {
          const game = GameInstance.getInstance();
          if (
            game.getLifecycleToken() !== token ||
            !this.isCurrentAnnouncementMessage(interaction) ||
            game.announced ||
            game.modifierMode !== "randomised" ||
            MatchRecoveryGate.getBlockReason()
          ) {
            await interaction.editReply(
              "This modifier roll is no longer available."
            );
            return;
          }
          this.resetModifierDerivedState();
          ModifierSelector.runSelection();
          this.customModifierRevision += 1;
          this.customModifierSessions.clear();
          await this.updateAnnouncementMessages();
          await interaction.editReply("🔄 Modifiers have been rerolled.");
        });
        break;

      default:
        await interaction.editReply("This doesn't do anything yet, sorry!");
        break;
    }
  }

  private isOrganiserInteraction(
    interaction: ButtonInteraction | StringSelectMenuInteraction
  ): boolean {
    const member = interaction.guild?.members.cache.get(interaction.user?.id);
    return PermissionsUtil.hasRole(member, "organiserRole");
  }

  private isCustomModifierSessionCurrent(
    session: CustomModifierSession | undefined
  ): session is CustomModifierSession {
    return (
      !!session &&
      !!this.announcementPreviewMessage &&
      session.previewMessage === this.announcementPreviewMessage &&
      session.revision === this.customModifierRevision &&
      !GameInstance.getInstance().announced &&
      !MatchRecoveryGate.getBlockReason()
    );
  }

  private getCustomModifierEditor(
    session: CustomModifierSession,
    notice?: string
  ) {
    const categories = this.modifierSelector.getCategories();
    const selectedCategory = categories.find(
      (category) => category.name === session.selectedCategory
    );
    const selectedModifiers = this.modifierSelector.selectionsFromChoices(
      session.choices
    );
    const summary = selectedModifiers.length
      ? selectedModifiers
          .map((modifier) => `• ${modifier.category}: ${modifier.name}`)
          .join("\n")
      : "No changes from baseline defaults.";

    const categorySelect = new StringSelectMenuBuilder()
      .setCustomId(`announcement-custom-category:${session.id}`)
      .setPlaceholder("Choose a modifier category")
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(
        categories.map((category) => ({
          label: category.name.slice(0, 100),
          description: `Current: ${session.choices[category.name]}`.slice(
            0,
            100
          ),
          value: category.name,
          default: category.name === selectedCategory?.name,
        }))
      );

    const components: Array<
      | ActionRowBuilder<StringSelectMenuBuilder>
      | ActionRowBuilder<ButtonBuilder>
    > = [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        categorySelect
      ),
    ];

    if (selectedCategory) {
      const valueSelect = new StringSelectMenuBuilder()
        .setCustomId(`announcement-custom-value:${session.id}`)
        .setPlaceholder(`Choose ${selectedCategory.name}`.slice(0, 150))
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(
          selectedCategory.modifiers.map((modifier) => ({
            label: modifier.name.slice(0, 100),
            value: modifier.name,
            default: modifier.name === session.choices[selectedCategory.name],
          }))
        );
      components.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          valueSelect
        )
      );
    }

    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`announcement-custom-save:${session.id}`)
          .setLabel("Save")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`announcement-custom-reset:${session.id}`)
          .setLabel("Reset to Defaults")
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`announcement-custom-cancel:${session.id}`)
          .setLabel("Cancel")
          .setStyle(ButtonStyle.Danger)
      )
    );

    return {
      content: `${notice ? `${notice}\n\n` : ""}**Custom modifiers**\n${summary}`,
      components,
    };
  }

  private async openCustomModifierEditor(
    interaction: ButtonInteraction
  ): Promise<void> {
    if (!this.isOrganiserInteraction(interaction)) {
      await interaction.reply({
        content: "Only organisers can customise announcement modifiers.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (GameInstance.getInstance().announced) {
      await interaction.reply({
        content: "Modifiers cannot be changed after announcing.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!this.announcementPreviewMessage) {
      await interaction.reply({
        content: "This announcement preview is no longer active.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const blocked = MatchRecoveryGate.getBlockReason();
    if (blocked) {
      await interaction.reply({
        content: `Game announcement is blocked pending operator recovery: ${blocked}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const game = GameInstance.getInstance();
    const choices = this.modifierSelector.getDefaultChoices();
    for (const modifier of game.settings.modifiers) {
      choices[modifier.category] = modifier.name;
    }
    if (game.modifierMode === "default") {
      choices["Class Bans"] = "1 Captain Ban Each (Shared)";
    }
    const session: CustomModifierSession = {
      choices,
      previewMessage: this.announcementPreviewMessage,
      revision: this.customModifierRevision,
      id: randomUUID(),
    };
    this.customModifierSessions.set(interaction.user.id, session);
    await interaction.reply({
      ...this.getCustomModifierEditor(session),
      flags: MessageFlags.Ephemeral,
    });
  }

  private async handleCustomModifierButton(
    interaction: ButtonInteraction
  ): Promise<void> {
    if (!this.isOrganiserInteraction(interaction)) {
      await interaction.reply({
        content: "Only organisers can customise announcement modifiers.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const session = this.customModifierSessions.get(interaction.user.id);
    if (
      !this.isCustomModifierSessionCurrent(session) ||
      !["save", "reset", "cancel"].some(
        (action) =>
          interaction.customId === `announcement-custom-${action}:${session.id}`
      )
    ) {
      await interaction.reply({
        content: "This custom modifier editor has expired.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (interaction.customId === `announcement-custom-cancel:${session.id}`) {
      this.customModifierSessions.delete(interaction.user.id);
      await interaction.update({
        content: "Custom modifier changes discarded.",
        components: [],
      });
      return;
    }

    if (interaction.customId === `announcement-custom-reset:${session.id}`) {
      session.choices = this.modifierSelector.getDefaultChoices();
      session.selectedCategory = undefined;
      await interaction.update(
        this.getCustomModifierEditor(session, "Reset to baseline defaults.")
      );
      return;
    }

    await this.runLifecycleOperation(async () => {
      if (
        !this.isCustomModifierSessionCurrent(session) ||
        this.customModifierSessions.get(interaction.user.id) !== session
      ) {
        await interaction.reply({
          content: "This custom modifier editor has expired.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const selections = this.modifierSelector.selectionsFromChoices(
        session.choices
      );
      this.customModifierRevision += 1;
      this.resetModifierDerivedState();
      ModifierSelector.applySelection(selections);
      GameInstance.getInstance().modifierMode = "custom";
      this.customModifierSessions.clear();
      await Promise.all([
        this.updateAnnouncementMessages(),
        interaction.update({
          content: "Custom modifiers saved.",
          components: [],
        }),
      ]);
    });
  }

  public async handleSelectMenu(
    interaction: StringSelectMenuInteraction
  ): Promise<void> {
    if (!this.isOrganiserInteraction(interaction)) {
      await interaction.reply({
        content: "Only organisers can customise announcement modifiers.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const session = this.customModifierSessions.get(interaction.user.id);
    if (
      !this.isCustomModifierSessionCurrent(session) ||
      !["category", "value"].some(
        (action) =>
          interaction.customId === `announcement-custom-${action}:${session.id}`
      )
    ) {
      await interaction.reply({
        content: "This custom modifier editor has expired.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const categories = this.modifierSelector.getCategories();
    if (interaction.customId === `announcement-custom-category:${session.id}`) {
      const category = categories.find(
        (entry) => entry.name === interaction.values[0]
      );
      if (!category) {
        await interaction.reply({
          content: "That modifier category is no longer available.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      session.selectedCategory = category.name;
    } else if (
      interaction.customId === `announcement-custom-value:${session.id}`
    ) {
      const category = categories.find(
        (entry) => entry.name === session.selectedCategory
      );
      const value = interaction.values[0];
      if (!category?.modifiers.some((modifier) => modifier.name === value)) {
        await interaction.reply({
          content: "That modifier option is no longer available.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      session.choices[category.name] = value;
    }

    await interaction.update(this.getCustomModifierEditor(session));
  }

  public async handleAutocomplete(
    interaction: AutocompleteInteraction
  ): Promise<void> {
    const focused = interaction.options.getFocused(true);
    if (
      focused.name !== "organiser" &&
      focused.name !== "host" &&
      focused.name !== "banned_classes" &&
      focused.name !== "map"
    ) {
      await interaction.respond([]);
      return;
    }
    const query = String(focused.value ?? "").toLowerCase();
    if (focused.name === "organiser" || focused.name === "host") {
      const list =
        focused.name === "organiser"
          ? this.loadNames().organisers
          : this.loadNames().hosts;
      const filtered = list
        .filter((entry) => entry.ign.toLowerCase().includes(query))
        .slice(0, AnnouncementCommand.maxAutoResults)
        .map((entry) => ({
          name: entry.ign,
          value: entry.ign,
        }));
      await interaction.respond(filtered);
      return;
    }

    if (focused.name === "banned_classes") {
      await interaction.respond(announcementClassChoices(query));
      return;
    }

    if (focused.name === "map") {
      await interaction.respond(announcementMapChoices(query));
      return;
    }
  }

  private loadNames(): {
    organisers: Array<{ ign: string; discordId?: string }>;
    hosts: Array<{ ign: string; discordId?: string }>;
  } {
    try {
      const raw = readFileSync(AnnouncementCommand.namesPath, "utf8");
      const parsed = JSON.parse(raw) as {
        organisers?: Array<{ ign: string; discordId?: string }>;
        hosts?: Array<{ ign: string; discordId?: string }>;
      };
      return {
        organisers: parsed.organisers ?? [],
        hosts: parsed.hosts ?? [],
      };
    } catch {
      return { organisers: [], hosts: [] };
    }
  }

  private createGameAnnouncementEmbed(
    preview: boolean,
    organiser?: string | null,
    host?: string | null
  ) {
    const game = CurrentGameManager.getCurrentGame();
    const registrationChannelId =
      ConfigManager.getConfig().channels.registration;

    // Announcements describe rating eligibility, not the final attendance
    // decision made when the game starts (the roster may still change).
    const doubleElo =
      game.isDoubleElo && !game.organiserNoElo && !game.isRelaxedSeason;
    const attendanceRequirement = `${GameInstance.MIN_ELO_PLAYER_COUNT}+ players`;
    const eloValue = game.isRelaxedSeason
      ? "**Disabled** (Relaxed season)"
      : game.organiserNoElo
        ? "**Disabled**"
        : `**${doubleElo ? "Double Elo" : "Enabled"}** (${attendanceRequirement})`;

    // Recovery also recognises the Double Elo and Relaxed season markers
    // in the description, so retain them for backwards compatibility.
    const ratingBanner = game.isRelaxedSeason
      ? "**🎈 Relaxed season - no Elo!**\n\n"
      : doubleElo
        ? "**🌟 A special Double Elo game! 🌟**\n\n"
        : "";

    const sharedBans = Array.from(
      new Set([
        ...(game.settings.organiserBannedClasses ?? []),
        ...(game.settings.sharedCaptainBannedClasses ?? []),
      ])
    );
    const bannedClassesValue = sharedBans.length
      ? sharedBans.map((v) => prettifyName(v)).join(", ")
      : "None";

    const embed = announcementEmbed(
      `🎉 FRIENDLY WAR ANNOUNCEMENT${preview ? " [PREVIEW]" : ""}`,
      `${ratingBanner}Sign up in <#${registrationChannelId}> to join!`,
      game.startTime,
      game.settings.map
        ? `**${prettifyName(game.settings.map)}**`
        : game.mapVoteManager
          ? `Map vote${
              preview
                ? ` **[${game.mapVoteManager.maps.map(prettifyName).join(", ")}]**`
                : ""
            }`
          : "TBD"
    ).addFields(
      // {
      //   name: "⛏️ **MINERUSHING**",
      //   value:
      //     game.settings.minerushing === true
      //       ? "**Yes**"
      //       : game.settings.minerushing === false
      //         ? "**No**"
      //         : game.minerushVoteManager
      //           ? "Voting..."
      //           : "TBD",
      //   inline: true,
      // },
      {
        name: "🚫 **BANNED CLASSES**",
        value: bannedClassesValue,
        inline: false,
      },
      {
        name: "🎭 **SCENARIO**",
        value: game.scenarios.definition?.name ?? "None",
        inline: true,
      },
      {
        name: "🏅 **ELO**",
        value: eloValue,
        inline: true,
      },
      {
        name: "⚙️ **MODIFIERS**",
        value:
          game.settings.modifiers.length > 0
            ? `**${game.settings.modifiers
                .map((m) => `${m.category}: ${m.name}`)
                .join("\n")}**`
            : "**None**",
        inline: false,
      }
    );

    let footerText = "";
    if (organiser && host) {
      footerText = `Organised by ${organiser} - Hosted by ${host}`;
    } else if (organiser) {
      footerText = `Organised by ${organiser}`;
    } else if (host) {
      footerText = `Hosted by ${host}`;
    }
    if (footerText) {
      embed.setFooter({
        text: footerText,
        iconURL: "https://shotbow.net/presskit/images/icon.png",
      });
    }
    embed.setTimestamp();

    const embeds = announcementScenarioEmbeds(embed, game.scenarios.definition);
    return preview
      ? { embeds, components: this.getEditComponents(false) }
      : { embeds };
  }

  private async updateAnnouncementMessages() {
    const { embeds } = this.createGameAnnouncementEmbed(false);
    const isConfirmed = GameInstance.getInstance().announced;
    const preview = this.announcementPreviewMessage;
    const announcement = this.announcementMessage;

    if (preview) {
      await preview.edit({
        embeds,
        components: this.getEditComponents(isConfirmed),
      });
    }

    if (announcement) {
      await announcement.edit({ embeds });
    }
  }

  private preparationNotice(): string {
    const game = CurrentGameManager.getCurrentGame();
    const missedAttendance =
      !!game.startTime && game.startTime.getTime() - Date.now() <= 15 * 60_000;
    const missedScenario = game.scenarios
      .snapshot()
      ?.triggers?.some((run) => run.status === "missed");
    if (!missedAttendance && !missedScenario) return "";
    return (
      "\n\nSome automatic preparation deadlines have passed. " +
      (missedAttendance
        ? "Prepare captains and teams manually when enough players have registered. "
        : "") +
      (game.scenarios.definition
        ? "Use /game scenario status to check the next steps; you can prepare manually or adjust the start time."
        : "")
    );
  }

  private isCollectorGameCurrent(
    token: string,
    previewMessage: Message<boolean> | undefined
  ) {
    const game = CurrentGameManager.getCurrentGame();
    return (
      game.getLifecycleToken() === token &&
      !game.isRestarting &&
      !game.isFinished &&
      this.announcementPreviewMessage === previewMessage
    );
  }

  private async handleEditTime(interaction: ButtonInteraction) {
    const token = CurrentGameManager.getCurrentGame().getLifecycleToken();
    const previewMessage = this.announcementPreviewMessage;
    await interaction.editReply(
      "Please enter the new time in your next message."
    );

    const channel = interaction.channel;
    if (!channel || !("createMessageCollector" in channel)) {
      await interaction.followUp(
        "This interaction must be used in a text-based channel."
      );
      return;
    }

    const filter = (msg: Message) => msg.author.id === interaction.user.id;
    const collector = channel.createMessageCollector({
      filter,
      max: 1,
      time: 30000,
    });

    collector.on("collect", async (msg) =>
      this.runLifecycleOperation(async () => {
        if (!this.isCollectorGameCurrent(token, previewMessage)) {
          collector.stop();
          await interaction.followUp(
            "This edit has expired. Please try again."
          );
          return;
        }
        const date = parseAnnouncementTime(msg.content);

        if (!date) {
          await interaction.followUp("Invalid date format. Please try again.");
          return;
        }

        date.setSeconds(0);
        const game = CurrentGameManager.getCurrentGame();
        game.startTime = date;
        if (game.announced) {
          CurrentGameManager.scheduleClassBanTimers();
          CurrentGameManager.scheduleCaptainTimers(interaction.guild!);
        }
        await game.mapVoteManager?.rescheduleFinalization();
        if (!this.isCollectorGameCurrent(token, previewMessage)) return;
        await this.updateAnnouncementMessages();
        if (!this.isCollectorGameCurrent(token, previewMessage)) return;
        await interaction.followUp(
          `The announcement time has been updated to ${formatTimestamp(date)}.${game.announced ? this.preparationNotice() : ""}`
        );
        collector.stop();
      }).catch((error) => console.error("Announcement input failed:", error))
    );

    collector.on("end", async (_, reason) => {
      if (reason === "time") {
        await interaction.followUp("Time input timed out. Please try again.");
      }
    });
  }

  private async handleEditMap(interaction: ButtonInteraction) {
    const token = CurrentGameManager.getCurrentGame().getLifecycleToken();
    const previewMessage = this.announcementPreviewMessage;
    await interaction.editReply(
      "Please enter the new map in your next message."
    );

    const channel = interaction.channel;
    if (!channel || !("createMessageCollector" in channel)) {
      await interaction.followUp(
        "This interaction must be used in a text-based channel."
      );
      return;
    }

    const filter = (msg: Message) => msg.author.id === interaction.user.id;
    const collector = channel.createMessageCollector({
      filter,
      max: 1,
      time: 30000,
    });

    collector.on("collect", async (msg) =>
      this.runLifecycleOperation(async () => {
        if (!this.isCollectorGameCurrent(token, previewMessage)) {
          collector.stop();
          await interaction.followUp(
            "This edit has expired. Please try again."
          );
          return;
        }
        const chosenMap = this.getMap(msg.content);

        if (chosenMap.error) {
          await interaction.followUp(chosenMap.error);
          return;
        }

        const game = CurrentGameManager.getCurrentGame();
        const previousVote = game.mapVoteManager;
        game.mapVoteManager = undefined;
        await previousVote?.cancelVote();
        if (!this.isCollectorGameCurrent(token, previewMessage)) return;
        switch (chosenMap.chooseMapType) {
          case "vote":
            game.startMapVote(chosenMap.maps);
            if (game.announced) await game.announce();
            break;
          case "random":
          case "specific":
            game.setMap(chosenMap.map);
            break;
        }

        await this.updateAnnouncementMessages(); // Update both messages
        await interaction.followUp(
          `The map has been updated to ${chosenMap.map ?? "a voting map list."}`
        );
        collector.stop();
      }).catch((error) => console.error("Announcement input failed:", error))
    );

    collector.on("end", async (_, reason) => {
      if (reason === "time") {
        await interaction.followUp("Map input timed out. Please try again.");
      }
    });
  }

  private async handleEditBannedClasses(interaction: ButtonInteraction) {
    const token = CurrentGameManager.getCurrentGame().getLifecycleToken();
    const previewMessage = this.announcementPreviewMessage;
    await interaction.editReply(
      "Please enter the new banned classes separated by commas, or type `none` for no banned classes."
    );

    const channel = interaction.channel;
    if (!channel || !("createMessageCollector" in channel)) {
      await interaction.followUp(
        "This interaction must be used in a text-based channel."
      );
      return;
    }

    const filter = (msg: Message) => msg.author.id === interaction.user.id;
    const collector = channel.createMessageCollector({
      filter,
      max: 1,
      time: 30000,
    });

    collector.on("collect", async (msg) =>
      this.runLifecycleOperation(async () => {
        if (!this.isCollectorGameCurrent(token, previewMessage)) {
          collector.stop();
          await interaction.followUp(
            "This edit has expired. Please try again."
          );
          return;
        }
        const bannedClasses = this.getBannedClasses(msg.content);

        if (bannedClasses.error) {
          await interaction.followUp(bannedClasses.error);
          return;
        }

        CurrentGameManager.getCurrentGame().settings.organiserBannedClasses =
          bannedClasses.bannedClasses;
        this.initialBannedClasses = [...bannedClasses.bannedClasses];

        await this.updateAnnouncementMessages(); // Update both messages
        await interaction.followUp(
          `The banned classes have been updated to ${
            bannedClasses.bannedClasses.length > 0
              ? bannedClasses.bannedClasses.join(", ")
              : "None"
          }.`
        );
        collector.stop();
      }).catch((error) => console.error("Announcement input failed:", error))
    );

    collector.on("end", async (_, reason) => {
      if (reason === "time") {
        await interaction.followUp(
          "Banned classes input timed out. Please try again."
        );
      }
    });
  }
}
