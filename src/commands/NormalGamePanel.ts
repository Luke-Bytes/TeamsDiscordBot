import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
} from "discord.js";
import { Channels } from "../Channels";
import { GameInstance } from "../database/GameInstance";
import { fetchGuildMember } from "../util/DiscordFailures";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { scenarioDashboard } from "../logic/scenarios/ScenarioDashboard";
import { openScenarioButton } from "../logic/scenarios/ScenarioPromptDelivery";
import {
  NORMAL_GAME_PANEL_ROUTE,
  NORMAL_GAME_SCENARIO_ROUTE,
  normalGamePanelRow,
} from "../logic/gameFeed/NormalGameFeedControls";
import { registrationButton } from "./RegisterCommand";
import { unregisterButton } from "./UnregisterCommand";
import { createGameStartPrompt } from "./GameCommand";
import { captainBanRow, captainBanWindowOpen } from "./CaptainClassBanControls";
import { teamGenerationRow } from "./NormalTeamGeneration";
import TeamCommand from "./TeamCommand";
import { winnerSelectionRow } from "./WinnerCommand";
import { gameResultRow } from "./NormalGameResultControls";
import { mvpVotingRow } from "./MVPCommand";
import { attendanceButton } from "./MissingCommand";
import { needRequestButton } from "./NeedCommand";
import { planPreparationButton } from "./PlanCommand";

/** Reopen from /registered or a current feed; never adopt a newer game. */
export async function openNormalGamePanel(interaction: ButtonInteraction) {
  const game = GameInstance.getInstance();
  const token = game.getLifecycleToken();
  const guild = interaction.guild;
  const scenarioView =
    interaction.customId === NORMAL_GAME_SCENARIO_ROUTE + token;
  const stale =
    "This game panel is no longer active. Open the current game feed or use /registered.";
  if (
    !guild ||
    guild.id !== Channels.gameFeed?.guild?.id ||
    !game.announced ||
    game.isRestarting ||
    (!scenarioView && interaction.customId !== NORMAL_GAME_PANEL_ROUTE + token)
  ) {
    await interaction.reply({ content: stale, flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const member = await fetchGuildMember(guild, interaction.user.id).catch(
    () => null
  );
  if (
    !member ||
    token !== game.getLifecycleToken() ||
    !game.announced ||
    game.isRestarting
  ) {
    await interaction.editReply(stale);
    return;
  }
  const organiser = PermissionsUtil.hasRole(member, "organiserRole");
  if (scenarioView) {
    if (!organiser || !game.scenarios.definition) {
      await interaction.editReply(
        "Only organisers can open an active scenario dashboard."
      );
      return;
    }
    await interaction.editReply({
      ...scenarioDashboard(game),
      allowedMentions: { parse: [] },
    });
    return;
  }

  const player = game
    .getPlayers()
    .find((p) => p.discordSnowflake === member.id);
  const team = player
    ? (["RED", "BLUE"] as const).find((side) =>
        game
          .getPlayersOfTeam(side)
          .some((p) => p.discordSnowflake === member.id)
      )
    : undefined;
  const captain =
    team && game.getCaptainOfTeam(team)?.discordSnowflake === member.id;
  const start = game.getGameStartStatus();
  const phase = game.isFinished
    ? "Game finished"
    : start === "started"
      ? "Game in progress"
      : start === "starting"
        ? "Starting game"
        : game.hasFinalizedPlayableTeams()
          ? "Teams ready"
          : "Registration and team preparation";
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("Friendly War • " + phase)
    .addFields(
      {
        name: "Registered",
        value: String(game.getPlayers().length),
        inline: true,
      },
      {
        name: "Red",
        value: String(game.getPlayersOfTeam("RED").length),
        inline: true,
      },
      {
        name: "Blue",
        value: String(game.getPlayersOfTeam("BLUE").length),
        inline: true,
      },
      {
        name: "Your registration",
        value: player
          ? team
            ? `${team === "RED" ? "Red" : "Blue"} team${captain ? " • Captain" : ""}`
            : game.lateSignups.has(member.id)
              ? "Registered • Late signup"
              : "Registered • Awaiting team"
          : "Not registered",
      }
    );
  const navigation = normalGamePanelRow(game);
  const rows: (
    | ActionRowBuilder<ButtonBuilder>
    | ActionRowBuilder<StringSelectMenuBuilder>
  )[] = [navigation];
  const teamChat =
    team === "RED"
      ? Channels.redTeamChat
      : team === "BLUE"
        ? Channels.blueTeamChat
        : undefined;
  if (teamChat?.guild?.id === guild.id && teamChat.id !== interaction.channelId)
    navigation.addComponents(
      new ButtonBuilder()
        .setURL(teamChat.url)
        .setLabel("Go to Your Team Chat")
        .setStyle(ButtonStyle.Link)
    );
  if (game.gameWinner)
    embed.addFields({
      name: "Winner",
      value: game.gameWinner === "RED" ? "Red team" : "Blue team",
    });
  if (game.isFinished && team && player)
    embed.addFields({
      name: "MVP voting",
      value: game.hasVotedMvp(member.id)
        ? "Your vote has been recorded."
        : game
              .getPlayersOfTeam(team)
              .some((p) => !p.captain && p.discordSnowflake !== member.id)
          ? "In your team chat, use `/mvp vote` to vote for a teammate who is not a captain or yourself."
          : "No eligible teammate to vote for.",
    });
  if (
    game.isFinished &&
    team &&
    !game.hasVotedMvp(member.id) &&
    game.endWorkflowStatus === "idle" &&
    teamChat?.id === interaction.channelId &&
    game
      .getPlayersOfTeam(team)
      .some((p) => !p.captain && p.discordSnowflake !== member.id)
  )
    rows.push(mvpVotingRow(game));
  if (!game.isFinished && start === "idle") {
    if (
      PermissionsUtil.isChannel(
        { channelId: interaction.channelId },
        "registration"
      )
    ) {
      rows.push(
        player
          ? new ActionRowBuilder<ButtonBuilder>().addComponents(
              unregisterButton(token)
            )
          : registrationButton(token)
      );
    } else if (Channels.registration?.guild?.id === guild.id) {
      rows.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setURL(Channels.registration.url)
            .setLabel("Go to Registration")
            .setStyle(ButtonStyle.Link)
        )
      );
    }
  }
  if (game.scenarios.definition) {
    embed.addFields({
      name: "Scenario",
      value: game.scenarios.definition.name,
    });
    const scenario = openScenarioButton(game);
    if (organiser)
      scenario.addComponents(
        new ButtonBuilder()
          .setCustomId(NORMAL_GAME_SCENARIO_ROUTE + token)
          .setLabel("Scenario Dashboard")
          .setStyle(ButtonStyle.Secondary)
      );
    rows.push(scenario);
  }
  if (captain && !game.isFinished) {
    embed.addFields({
      name: "Captain preparation",
      value:
        "In your team chat, use `/plan make` to prepare a plan and `/missing` to check your team's attendance without selecting a team.",
    });
    navigation.addComponents(attendanceButton(token));
    if (
      teamChat?.id === interaction.channelId &&
      team &&
      game.getPlayersOfTeam(team).filter((p) => p.ignUsed).length >= 3
    )
      navigation.addComponents(planPreparationButton(token));
    if (
      game.teamsDecidedBy &&
      !game.gameWinner &&
      start !== "starting" &&
      !TeamCommand.instance?.isTeamPickingSessionActive()
    )
      navigation.addComponents(needRequestButton(token));
    if (captainBanWindowOpen(game, member.id))
      rows.push(captainBanRow(game, member.id));
  }
  if (organiser) {
    if (
      (game.isFinished || start === "started") &&
      game.endWorkflowStatus === "idle"
    ) {
      rows.push(winnerSelectionRow(token));
      const result = gameResultRow(game);
      if (result) rows.push(result);
    }
    if (game.endWorkflowStatus !== "idle")
      embed.addFields({
        name: "Next step",
        value:
          game.endWorkflowStatus === "running"
            ? "Game end is in progress. Wait for it to complete before shutdown."
            : "Game end is incomplete. Inspect `/game diagnostics` and resolve the failed workflow before shutdown.",
      });
    else if (game.isFinished)
      embed.addFields({
        name: "Next step",
        value: !game.gameWinner
          ? "Use `/winner set` to record the result before finalising."
          : (game.scenarios.runtimeShutdownBlock() ??
            "Complete MVP voting and use `/game shutdown` to finalise the game."),
      });
    else if (start === "started")
      embed.addFields({
        name: "Next step",
        value: game.gameWinner
          ? "Winner recorded. Use `/game end` to open MVP voting and move players back."
          : "Use `/winner set` to record the result, then `/game end`.",
      });
    else if (
      start === "idle" &&
      game.hasFinalizedPlayableTeams() &&
      !TeamCommand.instance?.isTeamPickingSessionActive()
    ) {
      const prompt = createGameStartPrompt();
      embed.addFields({ name: "Next step", value: prompt.content });
      rows.push(...prompt.components);
    } else if (start === "idle") {
      const scenarioBlock =
        game.scenarios.automationBlock("teams") ??
        game.scenarios.automationBlock("captains") ??
        game.scenarios.automationBlock("draft");
      const picking = TeamCommand.instance?.isTeamPickingSessionActive();
      embed.addFields({
        name: "Next step",
        value:
          scenarioBlock ??
          (picking
            ? "Team picking is in progress. Review and confirm the existing proposal."
            : "Choose a generation method below. Drafts require two captains; use `/captain set` or `/captain randomise` first."),
      });
      if (!scenarioBlock && !picking && game.getPlayers().length >= 2)
        rows.push(
          teamGenerationRow(game, {
            userId: member.id,
            guildId: guild.id,
            channelId: interaction.channelId,
          })
        );
    }
  }
  await interaction.editReply({
    embeds: [embed],
    components: rows,
    allowedMentions: { parse: [] },
  });
}
