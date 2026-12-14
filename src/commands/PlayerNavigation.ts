import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import type { Player } from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import { SeasonService } from "../database/SeasonService";
import {
  OwnedInteractionSessions,
  InteractionOwner,
} from "../util/OwnedInteractionSessions";
import {
  parseInteractionId,
  replyStaleControl,
} from "../util/InteractionRoutes";
import { escapeIgn } from "../util/Utils";
import type StatsCommand from "./StatsCommand";
import type HistoryCommand from "./HistoryCommand";
import type LeaderboardsCommand from "./LeaderboardsCommand";
import type ProfileEditCommand from "./ProfileEditCommand";
import type TitlesCommand from "./TitlesCommand";
import type WrappedCommand from "./WrappedCommand";
import type SeasonCommand from "./SeasonCommand";

const namespace = "ux:player:" as const;
const actions = [
  "explore",
  "stats",
  "detailed",
  "history",
  "ranking",
  "season-info",
  "titles",
  "wrapped",
  "edit",
  "previous",
  "next",
] as const;
const pageSize = 25;
type State = {
  playerId: string;
  discordId: string;
  season?: number;
  page: number;
  offeredSeasons?: number[];
  messageId?: string;
  busy: boolean;
};

function owner(interaction: {
  user: { id: string };
  guildId: string | null;
  channelId: string | null;
}): InteractionOwner {
  return {
    userId: interaction.user.id,
    guildId: interaction.guildId ?? "",
    channelId: interaction.channelId ?? "",
  };
}

export class PlayerNavigation {
  readonly buttonIds = actions.map((action) => namespace + action + ":");
  readonly selectMenuIds = [namespace + "season:"];
  private readonly sessions = new OwnedInteractionSessions<State>();

  constructor(
    private readonly stats: StatsCommand,
    private readonly history: HistoryCommand,
    private readonly leaderboards: LeaderboardsCommand,
    private readonly editor: ProfileEditCommand,
    private readonly titles: TitlesCommand,
    private readonly wrapped: WrappedCommand,
    private readonly seasons: SeasonCommand
  ) {}

  entry(interaction: Parameters<typeof owner>[0], player: Player) {
    const token = this.sessions.create(owner(interaction), {
      playerId: player.id,
      discordId: player.discordSnowflake,
      page: 0,
      busy: false,
    });
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      this.button("explore", token, "Explore player")
    );
  }

  private button(
    action: (typeof actions)[number],
    token: string,
    label: string,
    disabled = false
  ) {
    return new ButtonBuilder()
      .setCustomId(namespace + action + ":" + token)
      .setLabel(label)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled);
  }

  private async player(state: State) {
    const player = await prismaClient.player.findUnique({
      where: { id: state.playerId },
    });
    return player?.discordSnowflake === state.discordId ? player : null;
  }

  private async panel(
    token: string,
    state: State,
    player: Player,
    viewer: string
  ) {
    const seasons = await prismaClient.season.findMany({
      orderBy: { number: "desc" },
      skip: state.page * pageSize,
      take: pageSize + 1,
      select: { number: true, type: true },
    });
    state.offeredSeasons = seasons
      .slice(0, pageSize)
      .map((season) => season.number);
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("Player information")
      .setDescription(
        `**${escapeIgn(player.latestIGN ?? "Unknown player")}**\n${state.season === undefined ? "Choose a season to view reports." : "Season " + state.season + " · Choose a report below."}`
      )
      .setFooter({
        text: "Reports open separately. Return here to change season or report.",
      });
    const reports = new ActionRowBuilder<ButtonBuilder>().addComponents(
      this.button("stats", token, "Statistics", state.season === undefined),
      this.button(
        "detailed",
        token,
        "Detailed stats",
        state.season === undefined
      ),
      this.button(
        "history",
        token,
        "Match history",
        state.season === undefined
      ),
      this.button("ranking", token, "Leaderboard", state.season === undefined)
    );
    if (viewer === player.discordSnowflake)
      reports.addComponents(this.button("edit", token, "Edit profile"));
    const components: (
      | ActionRowBuilder<ButtonBuilder>
      | ActionRowBuilder<StringSelectMenuBuilder>
    )[] = [reports];
    const related = new ActionRowBuilder<ButtonBuilder>().addComponents(
      this.button(
        "season-info",
        token,
        "Season overview",
        state.season === undefined
      ),
      this.button("titles", token, "Available titles")
    );
    if (viewer === player.discordSnowflake)
      related.addComponents(
        this.button("wrapped", token, "My Wrapped", state.season === undefined)
      );
    components.push(related);
    if (seasons.length) {
      components.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(namespace + "season:" + token)
            .setPlaceholder("Choose a season")
            .addOptions(
              seasons.slice(0, pageSize).map((season) => ({
                label: `Season ${season.number}`,
                description: season.type === "RELAXED" ? "Relaxed" : "Ranked",
                value: String(season.number),
                default: season.number === state.season,
              }))
            )
        )
      );
    }
    if (state.page > 0 || seasons.length > pageSize) {
      components.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          this.button("previous", token, "Newer seasons", state.page === 0),
          this.button(
            "next",
            token,
            "Older seasons",
            seasons.length <= pageSize
          )
        )
      );
    }
    return {
      embeds: [embed],
      components,
      allowedMentions: { parse: [] as [] },
    };
  }

  async handleButton(interaction: ButtonInteraction): Promise<void> {
    const parsed = parseInteractionId(interaction.customId, namespace);
    const binding = owner(interaction);
    const state = parsed && this.sessions.get(parsed.token, binding);
    if (
      !parsed ||
      !state ||
      !actions.some((action) => action === parsed.action) ||
      (parsed.action === "explore"
        ? state.messageId !== undefined
        : state.messageId !== interaction.message.id)
    ) {
      await replyStaleControl(interaction);
      return;
    }
    if (state.busy || !this.sessions.allowNavigation(parsed.token, binding)) {
      await interaction.reply({
        content: "Please wait for the current player view.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    state.busy = true;
    try {
      if (parsed.action === "edit") {
        if (state.discordId !== interaction.user.id) {
          await replyStaleControl(interaction);
          return;
        }
        const player = await this.player(state);
        if (!player) {
          await replyStaleControl(interaction);
          return;
        }
        await this.editor.open(interaction);
        return;
      }
      if (parsed.action === "previous" || parsed.action === "next") {
        await interaction.deferUpdate();
        const player = await this.player(state);
        if (!player) {
          await interaction.editReply({
            content:
              "The linked player is no longer available. Reopen /profile.",
            embeds: [],
            components: [],
          });
          return;
        }
        const nextPage = Math.max(
          0,
          state.page + (parsed.action === "next" ? 1 : -1)
        );
        const exists = await prismaClient.season.count();
        if (nextPage * pageSize < exists) state.page = nextPage;
        await interaction.editReply(
          await this.panel(parsed.token, state, player, interaction.user.id)
        );
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const player = await this.player(state);
      if (!player) {
        await interaction.editReply(
          "The linked player is no longer available. Reopen /profile."
        );
        return;
      }
      if (parsed.action === "explore") {
        const active = await SeasonService.getActiveSeason();
        const menu: State = {
          ...state,
          busy: false,
          season: active?.number,
          messageId: (await interaction.fetchReply()).id,
        };
        const token = this.sessions.create(binding, menu);
        await interaction.editReply(
          await this.panel(token, menu, player, interaction.user.id)
        );
      } else if (parsed.action === "titles") {
        await this.titles.open(interaction);
      } else if (state.season === undefined) {
        await interaction.editReply("Choose a season first.");
      } else if (
        !(await prismaClient.season.findUnique({
          where: { number: state.season },
          select: { number: true },
        }))
      ) {
        await interaction.editReply(
          "That season is no longer available. Choose another season."
        );
      } else if (parsed.action === "stats" || parsed.action === "detailed") {
        await this.stats.open(
          interaction,
          player,
          state.season,
          parsed.action === "detailed",
          true
        );
      } else if (parsed.action === "history") {
        await this.history.open(interaction, player, state.season, true);
      } else if (parsed.action === "ranking") {
        await this.leaderboards.open(interaction, state.season, player);
      } else if (parsed.action === "season-info") {
        await this.seasons.openView(interaction, state.season);
      } else if (parsed.action === "wrapped") {
        if (player.discordSnowflake !== interaction.user.id) {
          await interaction.editReply(
            "Wrapped is only available for your own player record."
          );
          return;
        }
        await this.wrapped.open(interaction, state.season);
      }
    } finally {
      state.busy = false;
    }
  }

  async handleSelect(interaction: StringSelectMenuInteraction): Promise<void> {
    const parsed = parseInteractionId(interaction.customId, namespace);
    const binding = owner(interaction);
    const state = parsed && this.sessions.get(parsed.token, binding);
    if (
      !parsed ||
      parsed.action !== "season" ||
      !state ||
      state.messageId !== interaction.message.id
    ) {
      await replyStaleControl(interaction);
      return;
    }
    if (state.busy || !this.sessions.allowNavigation(parsed.token, binding)) {
      await interaction.reply({
        content: "Please wait for the current player view.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const number = Number(interaction.values[0]);
    if (
      interaction.values.length !== 1 ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      !state.offeredSeasons?.includes(number)
    ) {
      await replyStaleControl(interaction);
      return;
    }
    state.busy = true;
    try {
      await interaction.deferUpdate();
      const [player, season] = await Promise.all([
        this.player(state),
        prismaClient.season.findUnique({
          where: { number },
          select: { number: true },
        }),
      ]);
      if (!player || !season) {
        await interaction.followUp({
          content: "That player or season is no longer available.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      state.season = season.number;
      await interaction.editReply(
        await this.panel(parsed.token, state, player, interaction.user.id)
      );
    } finally {
      state.busy = false;
    }
  }
}
