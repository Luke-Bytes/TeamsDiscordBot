import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import { Command } from "./CommandInterface.js";
import { CurrentGameManager } from "../logic/CurrentGameManager";
import type { GameInstance } from "../database/GameInstance";
import { escapeText } from "../util/Utils";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { MVP_VOTE_ELO_BONUS } from "../logic/Elo";
import { MatchRecoveryGate } from "../logic/MatchRecoveryGate";
import { Channels } from "../Channels";
import { OwnedInteractionSessions } from "../util/OwnedInteractionSessions";
import { parseInteractionId } from "../util/InteractionRoutes";

export const MVP_OPEN_ROUTE = "ux:fwmvp:open:";
const MVP_SELECT_ROUTE = "ux:fwmvp:vote:";
const PAGE_SIZE = 23;

type VoteInteraction =
  | ChatInputCommandInteraction
  | StringSelectMenuInteraction;
type Ballot = {
  lifecycle: string;
  team: "RED" | "BLUE";
  page: number;
  choices: string[];
};

const ballots = new OwnedInteractionSessions<Ballot>();

export function mvpVotingRow(game: GameInstance) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(MVP_OPEN_ROUTE + game.getLifecycleToken())
      .setLabel("Vote for MVP")
      .setStyle(ButtonStyle.Primary)
  );
}

function voterTeam(game: GameInstance, userId: string) {
  return (["RED", "BLUE"] as const).find((team) =>
    game
      .getPlayersOfTeam(team)
      .some((player) => player.discordSnowflake === userId)
  );
}

function votingError(
  game: GameInstance,
  interaction: { user: { id: string }; channelId: string }
): string | undefined {
  if (!game.isFinished) return "The game is not finished yet.";
  if (game.isRestarting || MatchRecoveryGate.getBlockReason())
    return "The match changed or voting closed; no vote was recorded.";
  const team = voterTeam(game, interaction.user.id);
  if (!team) return "You are not part of a decided team and cannot vote.";
  if (
    !PermissionsUtil.isChannel(
      interaction,
      team === "RED" ? "redTeamChat" : "blueTeamChat"
    )
  )
    return "You must use this command in your team's respective channel!";
}

function owner(interaction: ButtonInteraction | StringSelectMenuInteraction) {
  return {
    userId: interaction.user.id,
    guildId: interaction.guildId ?? "",
    channelId: interaction.channelId,
  };
}

function ballotView(
  game: GameInstance,
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  requestedPage: number
) {
  const team = voterTeam(game, interaction.user.id)!;
  const candidates = game
    .getPlayersOfTeam(team)
    .filter(
      (player) =>
        !player.captain && player.discordSnowflake !== interaction.user.id
    );
  if (!candidates.length)
    return { content: "No eligible teammate to vote for.", components: [] };
  const pages = Math.ceil(candidates.length / PAGE_SIZE);
  const page = Math.min(Math.max(requestedPage, 0), pages - 1);
  const options = candidates
    .slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
    .map((player) => ({
      label: (player.latestIGN ?? player.ignUsed ?? "Unknown player").slice(
        0,
        100
      ),
      value: player.discordSnowflake,
    }));
  const choices = options.map((option) => option.value);
  if (page > 0) options.push({ label: "Previous page", value: "page:prev" });
  if (page + 1 < pages)
    options.push({ label: "Next page", value: "page:next" });
  const token = ballots.create(owner(interaction), {
    lifecycle: game.getLifecycleToken(),
    team,
    page,
    choices,
  });
  return {
    content: `Choose your team's MVP. You cannot vote for yourself or a captain. (Page ${page + 1}/${pages})`,
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(MVP_SELECT_ROUTE + token)
          .setPlaceholder("Choose a teammate")
          .addOptions(options)
      ),
    ],
  };
}

export default class MVPCommand implements Command {
  data = new SlashCommandBuilder()
    .setName("mvp")
    .setDescription("Manage MVP-related actions.")
    .addSubcommand((subcommand) =>
      subcommand
        .setName("vote")
        .setDescription("Vote for the MVP of your team.")
        .addStringOption((option) =>
          option
            .setName("player")
            .setDescription(
              "The username or Discord ID of the player to vote for"
            )
            .setRequired(true)
        )
    );

  name = "mvp";
  description = "Manage MVP-related actions.";
  interactionNamespace = "ux:fwmvp:" as const;
  buttonIds = [MVP_OPEN_ROUTE];
  selectMenuIds = [MVP_SELECT_ROUTE];

  async execute(interaction: ChatInputCommandInteraction) {
    if (interaction.options.getSubcommand() !== "vote") return;
    const game = CurrentGameManager.getCurrentGame();
    const token = game.getLifecycleToken();
    const error = votingError(game, interaction);
    if (error) {
      await interaction.reply({
        content: error,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const identifier = interaction.options.getString("player", true);
    const target = await game.findPlayerByNameOrDiscord(
      identifier.replace(/<@([^>]+)>/g, "$1")
    );
    await this.vote(interaction, token, target?.discordSnowflake);
  }

  async handleButtonPress(interaction: ButtonInteraction) {
    const game = CurrentGameManager.getCurrentGame();
    const error =
      !interaction.guild ||
      interaction.guild.id !== Channels.gameFeed?.guild?.id ||
      interaction.customId !== MVP_OPEN_ROUTE + game.getLifecycleToken() ||
      !game.announced
        ? "This ballot is no longer active. Open the current game panel."
        : votingError(game, interaction);
    if (error || game.hasVotedMvp(interaction.user.id)) {
      await interaction.reply({
        content: error ?? "You have already voted for MVP.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({
      ...ballotView(game, interaction, 0),
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  async handleSelectMenu(interaction: StringSelectMenuInteraction) {
    const game = CurrentGameManager.getCurrentGame();
    const parsed = parseInteractionId(
      interaction.customId,
      this.interactionNamespace
    );
    const ballot =
      parsed?.action === "vote"
        ? ballots.consume(parsed.token, owner(interaction))
        : undefined;
    const error = votingError(game, interaction);
    const value = interaction.values[0];
    if (
      !ballot ||
      ballot.lifecycle !== game.getLifecycleToken() ||
      ballot.team !== voterTeam(game, interaction.user.id) ||
      interaction.guildId !== Channels.gameFeed?.guild?.id ||
      !game.announced ||
      interaction.values.length !== 1 ||
      error ||
      game.hasVotedMvp(interaction.user.id)
    ) {
      await interaction.reply({
        content:
          error ??
          "This ballot has expired or you have already voted. Open a fresh ballot.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (value === "page:prev" || value === "page:next") {
      await interaction.update({
        ...ballotView(
          game,
          interaction,
          ballot.page + (value === "page:next" ? 1 : -1)
        ),
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (!ballot.choices.includes(value)) {
      await interaction.reply({
        content: "That choice is not in this ballot. Open a fresh ballot.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await this.vote(interaction, ballot.lifecycle, value, true);
  }

  private async vote(
    interaction: VoteInteraction,
    token: string,
    targetId: string | undefined,
    component = false
  ) {
    const game = CurrentGameManager.getCurrentGame();
    const error =
      token !== game.getLifecycleToken()
        ? "The match changed or voting closed; no vote was recorded."
        : votingError(game, interaction);
    if (error) {
      await interaction.reply({
        content: error,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const target = game
      .getPlayers()
      .find((player) => player.discordSnowflake === targetId);
    const team = voterTeam(game, interaction.user.id);
    const problem = !target
      ? "Player not found."
      : voterTeam(game, target.discordSnowflake) !== team
        ? "You can only vote for players on your own team!"
        : target.captain
          ? "You cannot vote for a team captain!"
          : target.discordSnowflake === interaction.user.id
            ? "You cannot vote for yourself!"
            : undefined;
    if (problem || !target) {
      await interaction.reply({
        content: problem ?? "Player not found.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const result = game.voteMvp(interaction.user.id, target.discordSnowflake);
    if (result.error) {
      await interaction.reply({
        content: result.error,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const unrated = game.noElo || game.organiserNoElo || game.isRelaxedSeason;
    await interaction.reply({
      content: `Your MVP vote for ${escapeText(target.ignUsed ?? "Unknown Player")} has been recorded! ${unrated ? "Thanks for voting 🙂" : `You'll receive +${MVP_VOTE_ELO_BONUS} Elo for voting 🙂`}`,
      ...(component
        ? {
            embeds: [
              new EmbedBuilder().setFooter({
                text: `mvp-ballot:${target.discordSnowflake}`,
              }),
            ],
          }
        : {}),
      allowedMentions: { parse: [] },
    });
  }
}
