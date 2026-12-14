import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
} from "discord.js";
import { randomUUID } from "node:crypto";
import { Command } from "./CommandInterface";
import { SeasonService } from "../database/SeasonService";
import { PrismaUtils } from "../util/PrismaUtils";
import {
  generatePersonalSeasonWrapped,
  PersonalSeasonWrappedResult,
} from "../logic/seasonRecap/PersonalSeasonWrapped";
import { loadMinecraftHead } from "../util/MinecraftHead";
import { DEFAULT_TIER_LIST_CONFIG } from "../ConfigManager";
import { MojangAPI } from "../api/MojangAPI";

const PREFIX = "wrapped:page:";
const TTL = 10 * 60 * 1000;
const MAX_SESSIONS = 100;
const HEAD_FILENAME = "minecraft-head.png";
type Session = {
  owner: string;
  expires: number;
  wrapped: PersonalSeasonWrappedResult;
  thumbnail: string;
};

export default class WrappedCommand implements Command {
  public name = "wrapped";
  public description = "Generate your personal season recap.";
  public buttonIds: string[] = [PREFIX];
  public data: SlashCommandOptionsOnlyBuilder;
  private readonly sessions = new Map<string, Session>();

  constructor() {
    this.data = new SlashCommandBuilder()
      .setName(this.name)
      .setDescription(this.description)
      .addIntegerOption((option) =>
        option
          .setName("season")
          .setDescription(
            "Completed season to recap (default: previous season)"
          )
          .setRequired(false)
      );
  }

  private embed(session: Session, index: number) {
    const { wrapped, thumbnail } = session;
    const page = index === 0 ? undefined : wrapped.pages[index - 1];
    return new EmbedBuilder()
      .setColor("#1DB954")
      .setTitle(page ? `${wrapped.title} · ${page.name}` : wrapped.title)
      .setDescription(wrapped.description)
      .setThumbnail(thumbnail)
      .addFields(page?.fields ?? wrapped.fields)
      .setFooter({ text: wrapped.footer });
  }

  private buttons(id: string, session: Session, index: number) {
    if (!session.wrapped.pages.length) return [];
    return [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        ["Overview", ...session.wrapped.pages.map((p) => p.name)].map(
          (label, i) =>
            new ButtonBuilder()
              .setCustomId(`${PREFIX}${id}:${i}`)
              .setLabel(label)
              .setStyle(
                i === index ? ButtonStyle.Primary : ButtonStyle.Secondary
              )
              .setDisabled(i === index)
        )
      ),
    ];
  }

  async handleButtonPress(interaction: ButtonInteraction): Promise<void> {
    const [id, rawIndex] = interaction.customId.slice(PREFIX.length).split(":");
    const index = Number(rawIndex),
      session = this.sessions.get(id);
    if (!session || session.expires <= Date.now()) {
      this.sessions.delete(id);
      await interaction.reply({
        content:
          "This Wrapped has expired. Run /wrapped again for a fresh recap.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (interaction.user.id !== session.owner) {
      await interaction.reply({
        content:
          "Only the original requester can change this Wrapped page. Run /wrapped for your own.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (
      !/^\d+$/.test(rawIndex ?? "") ||
      !Number.isInteger(index) ||
      index < 0 ||
      index > session.wrapped.pages.length
    ) {
      await interaction.reply({
        content: "This Wrapped page is unavailable.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.update({
      embeds: [this.embed(session, index)],
      components: this.buttons(id, session, index),
      allowedMentions: { parse: [] },
    });
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    await this.open(interaction, interaction.options.getInteger("season"));
  }

  async open(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    requestedSeason: number | null
  ): Promise<void> {
    if (!interaction.deferred)
      await interaction.deferReply(
        interaction.isButton?.() ? { flags: MessageFlags.Ephemeral } : {}
      );
    const player = await PrismaUtils.findPlayer(interaction.user.id);
    if (!player) {
      await interaction.editReply("Player not found. Use /register first.");
      return;
    }
    const activeSeason = await SeasonService.getActiveSeasonNumber();
    const seasonNumber = requestedSeason ?? activeSeason - 1;
    if (seasonNumber >= activeSeason) {
      await interaction.editReply(
        seasonNumber === activeSeason
          ? `Season ${activeSeason} is still active. Wrapped is only available for completed seasons.`
          : `Season ${seasonNumber} has not happened yet. Wrapped is only available for completed seasons.`
      );
      return;
    }
    if (seasonNumber < 1) {
      await interaction.editReply("No completed seasons are available yet.");
      return;
    }
    try {
      const wrapped = await generatePersonalSeasonWrapped({
        seasonNumber,
        playerId: player.id,
        requireCompleted: true,
      });
      if (!wrapped) {
        await interaction.editReply(
          `No wrapped stats found for you in Season ${seasonNumber}.`
        );
        return;
      }
      const avatarUrl =
        interaction.member && "displayAvatarURL" in interaction.member
          ? interaction.member.displayAvatarURL()
          : interaction.user.displayAvatarURL();
      const identifier = MojangAPI.validUUID(player.primaryMinecraftAccount)
        ? player.primaryMinecraftAccount
        : player.latestIGN;
      const head = identifier
        ? await loadMinecraftHead(
            identifier,
            128,
            DEFAULT_TIER_LIST_CONFIG.image.headUrlTemplate,
            fetch,
            1500
          )
        : null;
      const session: Session = {
        owner: interaction.user.id,
        expires: Date.now() + TTL,
        wrapped,
        thumbnail: head ? `attachment://${HEAD_FILENAME}` : avatarUrl,
      };
      const id = randomUUID();
      for (const [key, value] of this.sessions)
        if (value.expires <= Date.now()) this.sessions.delete(key);
      while (this.sessions.size >= MAX_SESSIONS)
        this.sessions.delete(this.sessions.keys().next().value!);
      if (wrapped.pages.length) this.sessions.set(id, session);
      try {
        await interaction.editReply({
          embeds: [this.embed(session, 0)],
          components: this.buttons(id, session, 0),
          allowedMentions: { parse: [] },
          ...(head
            ? { files: [new AttachmentBuilder(head, { name: HEAD_FILENAME })] }
            : {}),
        });
      } catch (error) {
        this.sessions.delete(id);
        throw error;
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("not found")) {
        await interaction.editReply(`Season #${seasonNumber} not found.`);
        return;
      }
      if (
        error instanceof Error &&
        error.message === "Season is not completed."
      ) {
        await interaction.editReply(
          `Season ${seasonNumber} is not completed. Wrapped is only available for completed seasons.`
        );
        return;
      }
      throw error;
    }
  }
}
