import {
  ActionRowBuilder,
  ChatInputCommandInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import type TeamCommand from "./TeamCommand";
import { ConfigManager } from "../ConfigManager";
import { CurrentGameManager } from "../logic/CurrentGameManager";
import { normalPickingBlockReason } from "../logic/EventPickingOwnership";
import { GuildMembership } from "../logic/GuildMembership";
import { DraftTeamPickingSession } from "../logic/teams/DraftTeamPickingSession";
import { RandomTeamPickingSession } from "../logic/teams/RandomTeamPickingSession";
import type { TeamPickingSession } from "../logic/teams/TeamPickingSession";
import { DiscordUtil } from "../util/DiscordUtil";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { discordErrorCode } from "../util/DiscordFailures";
import type { GameInstance } from "../database/GameInstance";
import {
  InteractionOwner,
  OwnedInteractionSessions,
} from "../util/OwnedInteractionSessions";
import { parseInteractionId } from "../util/InteractionRoutes";

export const TEAM_GENERATION_NAMESPACE = "ux:fwteam:" as const;
export const TEAM_GENERATION_ROUTE = TEAM_GENERATION_NAMESPACE + "generate:";
const methods = [
  { label: "Snake draft", value: "snake" },
  { label: "Draft", value: "draft" },
  { label: "Elo balanced", value: "elo" },
  { label: "Balanced teams", value: "balance" },
  { label: "Random teams", value: "random" },
];

const sessions = new OwnedInteractionSessions<string>();

export function teamGenerationRow(game: GameInstance, owner: InteractionOwner) {
  const token = sessions.create(owner, game.getLifecycleToken());
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(TEAM_GENERATION_ROUTE + token)
      .setPlaceholder("Choose team generation method")
      .addOptions(methods)
  );
}

export function consumeTeamGenerationTarget(
  interaction: StringSelectMenuInteraction
) {
  const parsed = parseInteractionId(
    interaction.customId,
    TEAM_GENERATION_NAMESPACE
  );
  if (
    parsed?.action !== "generate" ||
    !interaction.guildId ||
    interaction.values.length !== 1
  )
    return;
  return sessions.consume(parsed.token, {
    userId: interaction.user.id,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
  });
}

type GenerationInteraction =
  | ChatInputCommandInteraction
  | StringSelectMenuInteraction;

/** Caller holds the normal roster queue and has acknowledged the interaction. */
export async function generateNormalTeams(
  command: TeamCommand,
  interaction: GenerationInteraction,
  method: string | null,
  token: string,
  authorise: (refresh: boolean) => Promise<boolean>,
  initialize: (session: TeamPickingSession) => Promise<void>
) {
  const game = CurrentGameManager.getCurrentGame();
  const config = ConfigManager.getConfig();
  const current = () =>
    game.getLifecycleToken() === token &&
    !game.isRestarting &&
    !game.isFinished &&
    game.getGameStartStatus() === "idle";
  const isOrganiser = await authorise(false);
  if (!current()) {
    await interaction.editReply({
      content: "The game changed or team preparation is no longer open.",
    });
    return;
  }
  if (!methods.some((choice) => choice.value === method)) {
    await interaction.editReply({
      content: "Choose a valid team generation method.",
    });
    return;
  }
  if (!isOrganiser) {
    await interaction.editReply({
      content: "You do not have permission to run this command!",
    });
    return;
  }

  if (!game.announced) {
    await interaction.editReply({
      content:
        "A game has not been announced yet. Please use `/announce start`.",
    });
    return;
  }

  const scenarioBlock =
    game.scenarios.automationBlock("teams") ??
    game.scenarios.automationBlock("captains") ??
    game.scenarios.automationBlock("draft");
  if (scenarioBlock) {
    await interaction.editReply({ content: scenarioBlock });
    return;
  }
  if (command.isTeamPickingSessionActive()) {
    await interaction.editReply({
      content:
        "A team picking session is already in process. Cancel that one before creating another.",
    });
    return;
  }
  if (!interaction.guild) {
    await interaction.editReply({ content: "This command requires a guild." });
    return;
  }
  const blocked = await normalPickingBlockReason(interaction.guild.id);
  if (blocked) {
    await interaction.editReply({ content: blocked });
    return;
  }
  if (!current()) {
    await interaction.editReply("The game changed before team generation.");
    return;
  }
  if (command.teamPickingSession) command.teamPickingSession = undefined;
  try {
    const departed = await GuildMembership.reconcile(
      interaction.guild,
      command
    );
    if (departed.length)
      console.warn(
        `Removed ${departed.length} absent players before generation`
      );
  } catch (error) {
    console.error("Team generation blocked by uncertain member lookup", error);
    await interaction.editReply({
      content:
        "Could not verify the roster with Discord. No teams were generated; please retry.",
    });
    return;
  }
  if (game.getPlayers().length < 2) {
    await interaction.editReply({
      content:
        "At least two present, registered players are required to generate teams.",
    });
    return;
  }
  if (
    (method === "draft" || method === "snake") &&
    (!game.getCaptainOfTeam("RED") || !game.getCaptainOfTeam("BLUE"))
  ) {
    await interaction.editReply({
      content:
        "You can't draft teams without setting captains for both teams first!",
    });
    return;
  }

  if (method === "draft" || method === "snake") {
    const undecidedCount = game.getPlayersOfTeam("UNDECIDED").length;
    if (undecidedCount % 2 !== 0) {
      await interaction.editReply({
        content:
          "You need an even number of registered players to start draft team picking.",
      });
      return;
    }
  }

  if (!current() || !(await authorise(true)) || !current()) {
    await interaction.editReply({
      content:
        "The game or your organiser permission changed. No teams were generated.",
    });
    return;
  }
  const teamPickingChannelIds = [config.channels.teamPickingChat];
  try {
    await DiscordUtil.cleanUpAllChannelMessages(
      interaction.guild,
      teamPickingChannelIds
    );
  } catch (error) {
    console.error(
      "Failed to clean up team picking chat while generating teams:",
      error
    );
  }

  if (!current() || !(await authorise(true)) || !current()) {
    await interaction.editReply({
      content:
        "The game or your organiser permission changed. No teams were generated.",
    });
    return;
  }
  switch (method) {
    case "random":
      await initialize(new RandomTeamPickingSession("random"));
      break;
    case "draft":
      await initialize(new DraftTeamPickingSession("draft"));
      break;
    case "snake":
      await initialize(new DraftTeamPickingSession("snake"));
      break;
    case "elo":
      await initialize(new RandomTeamPickingSession("elo"));
      break;
    case "balance":
      await initialize(new RandomTeamPickingSession("balance"));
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
        await GuildMembership.handleDeparture(player.discordSnowflake, command);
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
        await GuildMembership.handleDeparture(player.discordSnowflake, command);
      } else {
        roleWarnings.push(player.ignUsed ?? player.discordSnowflake);
      }
    }
  }

  await interaction.editReply({
    content: !command.isTeamPickingSessionActive()
      ? "Team generation was cancelled because the roster changed."
      : roleWarnings.length
        ? `Team picking started, but role changes failed for ${roleWarnings.length} player(s). Check Discord roles before starting the match.`
        : "Team picking now in progress.",
  });
}
