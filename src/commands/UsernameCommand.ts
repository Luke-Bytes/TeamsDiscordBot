import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import { Command } from "./CommandInterface";
import { MojangAPI } from "../api/MojangAPI";
import { prismaClient } from "../database/prismaClient";
import {
  assertUUIDOwner,
  type LinkedIdentity,
} from "../logic/EventIdentityRefresh";
import { updatePlayerIdentityAndEventSignups } from "../logic/EventIdentitySync";
import { EventRequestError } from "../logic/EventRequestError";
import { escapeText } from "../util/Utils";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { fetchGuildMember } from "../util/DiscordFailures";
import { OwnedInteractionSessions } from "../util/OwnedInteractionSessions";
import {
  parseInteractionId,
  replyStaleControl,
} from "../util/InteractionRoutes";

function identityErrorMessage(error: unknown) {
  if (error instanceof EventRequestError) return error.message;
  console.error(
    "[UsernameCommand] Unable to confirm identity outcome",
    error instanceof Error ? error.name : "unknown"
  );
  return "Unable to confirm the account update. Review its current association before retrying.";
}

const namespace = "ux:identity:" as const;
type Correction = {
  player: LinkedIdentity;
  oldUUID: string;
  newUUID: string;
  newName: string;
};

export default class UsernameCommand implements Command {
  name = "username";
  description = "Manage usernames";
  readonly interactionNamespace = namespace;
  buttonIds = [namespace + "confirm:", namespace + "cancel:"];
  private readonly confirmations = new OwnedInteractionSessions<Correction>();

  data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description)
    .addSubcommand((subcommand) =>
      subcommand
        .setName("update")
        .setDescription(
          "Refresh a linked username or review an account correction"
        )
        .addStringOption((option) =>
          option
            .setName("oldusername")
            .setDescription("Player's currently stored Minecraft username")
            .setRequired(true)
        )
        .addStringOption((option) =>
          option
            .setName("newusername")
            .setDescription("Verified current Minecraft username")
            .setRequired(true)
        )
    );

  async execute(interaction: ChatInputCommandInteraction) {
    if (!interaction.isChatInputCommand()) return;
    if (interaction.options.getSubcommand() !== "update") return;
    if (!(await PermissionsUtil.isUserAuthorised(interaction))) return;
    if (!interaction.guildId) return;

    const oldUsername = interaction.options.getString("oldusername", true);
    const newUsername = interaction.options.getString("newusername", true);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
      // Resolve the stored current name, not its potentially recycled provider
      // mapping or an ambiguous historical alias.
      const players = await prismaClient.player.findMany({
        where: { latestIGN: { equals: oldUsername, mode: "insensitive" } },
        take: 2,
      });
      const player = players[0];
      if (
        players.length !== 1 ||
        !MojangAPI.validUUID(player?.primaryMinecraftAccount)
      )
        throw new EventRequestError(
          "No unique linked player matches that stored username."
        );
      const oldUUID = player.primaryMinecraftAccount;
      const lookup = await MojangAPI.lookupUsername(newUsername, true);
      if (lookup.status !== "found")
        throw new EventRequestError(
          lookup.status === "unavailable"
            ? "Minecraft identity service is unavailable. No account changes were made."
            : "The requested Minecraft username could not be verified. No account changes were made."
        );
      const newUUID = lookup.uuid;
      const newName = await MojangAPI.uuidToUsername(newUUID, true);
      if (!newName || newName.toLowerCase() !== newUsername.toLowerCase())
        throw new EventRequestError(
          "The requested Minecraft account could not be verified. Retry with its current username."
        );
      await assertUUIDOwner(prismaClient, oldUUID, player.id);
      await assertUUIDOwner(prismaClient, newUUID, player.id);

      const correction = { player, oldUUID, newUUID, newName };
      if (oldUUID.toLowerCase() === newUUID.toLowerCase()) {
        const member = await fetchGuildMember(
          interaction.guild!,
          interaction.user.id
        );
        if (!PermissionsUtil.hasRole(member ?? undefined, "organiserRole"))
          throw new EventRequestError(
            "You no longer have permission to update accounts."
          );
        await interaction.editReply(await this.apply(correction));
        return;
      }
      const token = this.confirmations.create(
        {
          userId: interaction.user.id,
          guildId: interaction.guildId,
          channelId: interaction.channelId,
        },
        correction
      );
      await interaction.editReply({
        content:
          `Correct the linked account for <@${player.discordSnowflake}>?\n` +
          `Current: **${escapeText(player.latestIGN ?? oldUsername)}** (\`${oldUUID}\`)\n` +
          `Replacement: **${escapeText(newName)}** (\`${newUUID}\`)\n` +
          "This changes the linked account, not the player's statistics or historical matches. Confirm only if this is the intended member and account.",
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(namespace + "confirm:" + token)
              .setLabel("Correct account")
              .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
              .setCustomId(namespace + "cancel:" + token)
              .setLabel("Cancel")
              .setStyle(ButtonStyle.Secondary)
          ),
        ],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      await interaction.editReply({
        content: identityErrorMessage(error),
        allowedMentions: { parse: [] },
      });
    }
  }

  async handleButtonPress(interaction: ButtonInteraction) {
    const parsed = parseInteractionId(interaction.customId, namespace);
    if (
      !parsed ||
      !interaction.guildId ||
      !interaction.guild ||
      !["confirm", "cancel"].includes(parsed.action)
    ) {
      await replyStaleControl(interaction);
      return;
    }
    const correction = this.confirmations.consume(parsed.token, {
      userId: interaction.user.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
    });
    if (!correction) {
      await replyStaleControl(interaction);
      return;
    }
    await interaction.deferUpdate();
    if (parsed.action === "cancel") {
      await interaction.editReply({
        content: "Account correction cancelled.",
        components: [],
      });
      return;
    }
    try {
      const member = await fetchGuildMember(
        interaction.guild,
        interaction.user.id
      );
      if (!PermissionsUtil.hasRole(member ?? undefined, "organiserRole"))
        throw new EventRequestError(
          "You no longer have permission to correct accounts."
        );
      await interaction.editReply({
        content: await this.apply(correction),
        components: [],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      await interaction.editReply({
        content: identityErrorMessage(error),
        components: [],
        allowedMentions: { parse: [] },
      });
    }
  }

  private async apply({ player, oldUUID, newUUID, newName }: Correction) {
    const changed = await updatePlayerIdentityAndEventSignups(
      player,
      oldUUID,
      newUUID,
      newName
    );
    if (changed.count !== 1)
      throw new EventRequestError(
        "The stored identity changed. Reopen /username update and review the account."
      );
    return `Updated the linked Minecraft username to **${escapeText(newName)}**.`;
  }
}
