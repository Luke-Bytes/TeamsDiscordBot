import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
} from "discord.js";
import { AnniClass, AnniMap } from "@prisma/client";
import { Command } from "./CommandInterface";
import { prismaClient } from "../database/prismaClient";
import {
  parseDiscordTimestampInput,
  TIMESTAMP_TIMEZONES,
} from "../util/TimestampUtil";

export default class GameRequestCommand implements Command {
  name = "game-request";
  description = "Generate a formatted game request to send to Shotbow hosts";
  buttonIds: string[] = [];

  data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description)
    .addStringOption((option) =>
      option
        .setName("time")
        .setDescription("Unix timestamp or date/time (e.g. tomorrow 7pm)")
        .setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName("banned_classes")
        .setDescription("Banned classes, e.g. SWA, or none")
        .setRequired(true)
        .setAutocomplete(true)
    )
    .addStringOption((option) =>
      option
        .setName("map")
        .setDescription("Map name")
        .setRequired(true)
        .setAutocomplete(true)
    )
    .addStringOption((option) =>
      option
        .setName("phase_5_type")
        .setDescription("Phase 5 type")
        .setRequired(false)
        .addChoices(
          { name: "Bleed", value: "Bleed" },
          { name: "Double", value: "Double" },
          { name: "Nothing", value: "Nothing" }
        )
    )
    .addStringOption((option) =>
      option
        .setName("duel")
        .setDescription("Duel?")
        .setRequired(false)
        .addChoices(
          { name: "Yes", value: "Yes" },
          { name: "No", value: "No" }
        )
    )
    .addStringOption((option) =>
      option
        .setName("looking_for_players")
        .setDescription("Looking for players?")
        .setRequired(false)
        .addChoices(
          { name: "Yes", value: "Yes" },
          { name: "No", value: "No" }
        )
    )
    .addStringOption((option) =>
      option
        .setName("timezone")
        .setDescription("Timezone for natural language time")
        .setRequired(false)
        .addChoices(
          ...TIMESTAMP_TIMEZONES.map((timezone) => ({
            name: timezone,
            value: timezone,
          }))
        )
    );

  async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const focused = interaction.options.getFocused(true);
    const query = String(focused.value ?? "").toLowerCase();
    if (focused.name === "banned_classes") {
      const entries = ["none", ...Object.values(AnniClass).map((c) => c)];
      await interaction.respond(
        entries
          .filter((entry) => entry.toLowerCase().includes(query))
          .slice(0, 25)
          .map((entry) => ({ name: entry, value: entry }))
      );
      return;
    }

    if (focused.name === "map") {
      const entries = [
        "random",
        ...Object.values(AnniMap).map((map) => map.toLowerCase()),
      ];
      await interaction.respond(
        entries
          .filter((entry) => entry.toLowerCase().includes(query))
          .slice(0, 25)
          .map((entry) => ({
            name: entry.charAt(0).toUpperCase() + entry.slice(1),
            value: entry,
          }))
      );
      return;
    }

    await interaction.respond([]);
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const timeInput = interaction.options.getString("time", true);
    const timezone = interaction.options.getString("timezone");
    const parsedTime = parseDiscordTimestampInput(timeInput, timezone);

    if ("error" in parsedTime) {
      await interaction.reply({
        content: `❌ ${parsedTime.error}`,
      });
      return;
    }

    const player = await prismaClient.player.byDiscordSnowflake(
      interaction.user.id
    );
    const leaderIgn = player?.latestIGN ?? "";
    const bannedClasses = interaction.options.getString("banned_classes", true);
    const map = interaction.options.getString("map", true);
    const phase5Type = interaction.options.getString("phase_5_type") ?? "Nothing";
    const duel = interaction.options.getString("duel") ?? "Yes";
    const lookingForPlayers =
      interaction.options.getString("looking_for_players") ?? "No";

    await interaction.reply(
      [
        `:alarm_clock: Time: <t:${parsedTime.unix}:F>`,
        `:name_badge: Leader IGN: ${leaderIgn}`,
        `:x: Banned Classes: ${bannedClasses}`,
        `:map: Map: ${map}`,
        `:five: Phase 5 Type: ${phase5Type}`,
        `:people_wrestling: Duel: ${duel}`,
        `:eye: Looking for players: ${lookingForPlayers}`,
      ].join("\n")
    );
  }
}
