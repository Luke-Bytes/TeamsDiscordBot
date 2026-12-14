import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Guild,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import { Command } from "./CommandInterface";
import { DiscordUtil } from "../util/DiscordUtil";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { ConfigManager } from "../ConfigManager";
import { escapeText } from "../util/Utils";

type PendingRequest = {
  requestId: string;
  requesterId: string;
  targetId: string;
  guildId: string;
  channelId: string;
  expiresAt: number;
};

type ActiveSpectate = {
  guildId: string;
  targetId: string;
  channelId: string;
  expiresAt: number;
};

const REQUEST_TTL_MS = 15 * 60 * 1000;
const REJOIN_TTL_MS = 60 * 60 * 1000;

export default class SpectateCommand implements Command {
  public name = "spectate";
  public description = "Request or manage spectating";
  public buttonIds: string[] = ["spectate-accept:", "spectate-deny:"];

  private pendingRequests = new Map<string, PendingRequest>();
  private activeSpectates = new Map<string, ActiveSpectate>();
  private accepting = new Set<string>();
  private acceptingUsers = new Set<string>();

  public data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description)
    .addStringOption((option) =>
      option
        .setName("action")
        .setDescription("Spectate action")
        .setRequired(true)
        .addChoices(
          { name: "request", value: "request" },
          { name: "allow", value: "allow" },
          { name: "status", value: "status" },
          { name: "rejoin", value: "rejoin" },
          { name: "stop", value: "stop" }
        )
    )
    .addUserOption((option) =>
      option
        .setName("user")
        .setDescription("Target user for request/allow")
        .setRequired(false)
    );

  public async execute(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    if (!interaction.inGuild() || !interaction.guild) {
      await DiscordUtil.reply(
        interaction,
        "This command can only be used in a server."
      );
      return;
    }

    this.cleanupExpired();
    const action = interaction.options.getString("action", true);
    const targetUser = interaction.options.getUser("user");

    if (action === "request") {
      await this.handleRequest(interaction, targetUser?.id ?? null);
      return;
    }

    if (action === "allow") {
      await this.handleAllow(interaction, targetUser?.id ?? null);
      return;
    }

    if (action === "status") {
      await this.handleStatus(interaction);
      return;
    }

    if (action === "rejoin") {
      await this.handleRejoin(interaction);
      return;
    }

    if (action === "stop") {
      await this.handleStop(interaction);
      return;
    }
  }

  public async handleButtonPress(
    interaction: ButtonInteraction
  ): Promise<void> {
    this.cleanupExpired();
    const id = interaction.customId;
    if (id.startsWith("spectate-accept:")) {
      const requestId = id.slice("spectate-accept:".length);
      await this.handleAccept(interaction, requestId);
      return;
    }
    if (id.startsWith("spectate-deny:")) {
      const requestId = id.slice("spectate-deny:".length);
      await this.handleDeny(interaction, requestId);
    }
  }

  private cleanupExpired() {
    const now = Date.now();
    for (const [key, request] of this.pendingRequests) {
      if (request.expiresAt <= now) {
        this.pendingRequests.delete(key);
      }
    }
    for (const [key, active] of this.activeSpectates) {
      if (active.expiresAt <= now) {
        this.activeSpectates.delete(key);
      }
    }
  }

  private isCaptainOrClanLeader(member: GuildMember | null): boolean {
    if (!member) return false;
    return (
      PermissionsUtil.hasRole(member, "captainRole") ||
      PermissionsUtil.hasRole(member, "clanLeaderRole")
    );
  }

  private getMemberVoiceChannelId(member: GuildMember | null): string | null {
    return member?.voice?.channel?.id ?? null;
  }

  private createRequestId(requesterId: string, targetId: string): string {
    return `${requesterId}:${targetId}:${Date.now()}`;
  }

  private async handleRequest(
    interaction: ChatInputCommandInteraction,
    targetId: string | null
  ): Promise<void> {
    if (!targetId) {
      await DiscordUtil.reply(
        interaction,
        "You must mention a captain or clan leader to request spectating."
      );
      return;
    }

    const guild = interaction.guild!;
    const targetMember = await guild.members.fetch(targetId).catch(() => null);
    if (!targetMember || !this.isCaptainOrClanLeader(targetMember)) {
      await DiscordUtil.reply(
        interaction,
        "That user is not a captain or clan leader."
      );
      return;
    }

    const targetChannelId = this.getMemberVoiceChannelId(targetMember);
    if (!targetChannelId) {
      await DiscordUtil.reply(
        interaction,
        "That captain/clan leader must be in a voice channel to request spectating."
      );
      return;
    }

    if (
      [...this.pendingRequests.values()].filter(
        (request) => request.requesterId === interaction.user.id
      ).length >= 5
    ) {
      await DiscordUtil.reply(
        interaction,
        "You have five pending requests. Wait for a response or expiry before requesting again.",
        true
      );
      return;
    }
    if (this.pendingRequests.size >= 512) {
      await DiscordUtil.reply(
        interaction,
        "Too many pending spectate requests. Try again after existing requests expire.",
        true
      );
      return;
    }
    if (this.findPendingRequest(interaction.user.id, targetId, guild.id)) {
      await DiscordUtil.reply(
        interaction,
        "A request is already pending. Use /spectate action:status to check it.",
        true
      );
      return;
    }
    const requestId = this.createRequestId(interaction.user.id, targetId);
    this.pendingRequests.set(requestId, {
      requestId,
      requesterId: interaction.user.id,
      targetId,
      guildId: guild.id,
      channelId: targetChannelId,
      expiresAt: Date.now() + REQUEST_TTL_MS,
    });

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`spectate-accept:${requestId}`)
        .setLabel("Allow spectating")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`spectate-deny:${requestId}`)
        .setLabel("Deny request")
        .setStyle(ButtonStyle.Danger)
    );

    const requesterTag = escapeText(interaction.user.tag);
    const dmContent = `Spectate request from **${requesterTag}** for your current voice channel (<#${targetChannelId}>). Allow them to watch? This request expires in 15 minutes. If you change channels, they must request again.`;

    const dmSent = await targetMember.user
      .send({
        content: dmContent,
        components: [row],
        allowedMentions: { parse: [] },
      })
      .then(() => true)
      .catch(() => false);

    if (!dmSent) {
      await DiscordUtil.reply(
        interaction,
        "Couldn't DM the captain/clan leader. Your request is pending for 15 minutes. Ask them to use `/spectate action:allow user:@requester`.",
        true
      );
      return;
    }

    await DiscordUtil.reply(
      interaction,
      `Sent a spectate request to ${escapeText(targetMember.user.tag)}. Awaiting approval for 15 minutes. Use /spectate action:status to check progress.`,
      true
    );
  }

  private async handleAllow(
    interaction: ChatInputCommandInteraction,
    requesterId: string | null
  ): Promise<void> {
    if (!requesterId) {
      await DiscordUtil.reply(
        interaction,
        "You must mention the user who requested spectating."
      );
      return;
    }

    const guild = interaction.guild!;
    const authorMember = await guild.members
      .fetch(interaction.user.id)
      .catch(() => null);

    if (!this.isCaptainOrClanLeader(authorMember)) {
      await DiscordUtil.reply(
        interaction,
        "Only captains or clan leaders can allow spectating."
      );
      return;
    }

    const pending = this.findPendingRequest(
      requesterId,
      interaction.user.id,
      guild.id
    );
    if (!pending) {
      await DiscordUtil.reply(
        interaction,
        "No pending spectate request found for that user."
      );
      return;
    }

    await this.acceptRequest(interaction, pending, guild);
  }

  private async handleAccept(
    interaction: ButtonInteraction,
    requestId: string
  ): Promise<void> {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      await interaction.reply({
        content: "This spectate request has expired.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (interaction.user.id !== pending.targetId) {
      await interaction.reply({
        content: "Only the requested captain/clan leader can accept.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // Approval arrives in a DM; use the original guild, never another server.
    const guild =
      interaction.guild ??
      interaction.client?.guilds.cache.get(pending.guildId);
    if (!guild || guild.id !== pending.guildId) {
      await interaction.reply({
        content:
          "The original server is unavailable. Use /spectate action:allow in that server.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await this.acceptRequest(interaction, pending, guild);
  }

  private async handleDeny(
    interaction: ButtonInteraction,
    requestId: string
  ): Promise<void> {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      await interaction.reply({
        content: "This spectate request has expired.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (interaction.user.id !== pending.targetId) {
      await interaction.reply({
        content: "Only the requested captain/clan leader can deny.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (
      this.accepting.has(requestId) ||
      (interaction.guild && interaction.guild.id !== pending.guildId)
    ) {
      await interaction.reply({
        content:
          "This request is already being processed or belongs to another server.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    this.pendingRequests.delete(requestId);
    const guild =
      interaction.guild ??
      interaction.client?.guilds.cache.get(pending.guildId);
    const requester = await guild?.members
      .fetch(pending.requesterId)
      .catch(() => null);
    const notified = await requester?.user
      .send?.({
        content: "Your spectate request was denied.",
        allowedMentions: { parse: [] },
      })
      .then(() => true)
      .catch(() => false);
    await interaction.reply({
      content: notified
        ? "Spectate request denied. Requester notified."
        : "Spectate request denied. The requester could not be notified.",
      flags: MessageFlags.Ephemeral,
    });
  }

  private async acceptRequest(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    pending: PendingRequest,
    guild: Guild
  ): Promise<void> {
    if (
      this.accepting.has(pending.requestId) ||
      this.acceptingUsers.has(pending.requesterId) ||
      this.pendingRequests.get(pending.requestId) !== pending
    ) {
      await interaction.reply({
        content:
          "This request is already being processed or is no longer pending.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    this.accepting.add(pending.requestId);
    this.acceptingUsers.add(pending.requesterId);
    try {
      await this.completeAcceptance(interaction, pending, guild);
    } finally {
      this.accepting.delete(pending.requestId);
      this.acceptingUsers.delete(pending.requesterId);
    }
  }

  private async completeAcceptance(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    pending: PendingRequest,
    guild: Guild
  ): Promise<void> {
    const targetMember = await guild.members
      .fetch(pending.targetId)
      .catch(() => null);
    if (!targetMember || !this.isCaptainOrClanLeader(targetMember)) {
      await interaction.reply({
        content: "Captain/clan leader is not available anymore.",
        flags: MessageFlags.Ephemeral,
      });
      this.pendingRequests.delete(pending.requestId);
      return;
    }

    const targetChannelId = this.getMemberVoiceChannelId(targetMember);
    if (!targetChannelId || targetChannelId !== pending.channelId) {
      this.pendingRequests.delete(pending.requestId);
      await interaction.reply({
        content:
          "Your voice channel changed. Ask the requester to send a new spectate request.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const requesterMember = await guild.members
      .fetch(pending.requesterId)
      .catch(() => null);
    if (!requesterMember) {
      await interaction.reply({
        content: "Requester no longer exists in this server.",
        flags: MessageFlags.Ephemeral,
      });
      this.pendingRequests.delete(pending.requestId);
      return;
    }

    if (!requesterMember.voice?.channel?.id) {
      await interaction.reply({
        content:
          "Requester must join any voice channel before you can approve. The request remains pending; try Allow spectating again before it expires.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (
      pending.expiresAt <= Date.now() ||
      this.pendingRequests.get(pending.requestId) !== pending ||
      this.getMemberVoiceChannelId(targetMember) !== pending.channelId ||
      !this.isCaptainOrClanLeader(targetMember)
    ) {
      await interaction.reply({
        content:
          "The request expired or the voice context changed. Ask for a new request.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (this.activeSpectates.has(pending.requesterId)) {
      await interaction.reply({
        content:
          "The requester already has an approved spectate session. They must stop it before another is approved.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (this.activeSpectates.size >= 512) {
      await interaction.reply({
        content: "Too many active spectate sessions. Try again later.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const spectatorRoleId = ConfigManager.getConfig().roles.spectatorRole;
    try {
      await DiscordUtil.assignRole(requesterMember, spectatorRoleId);
      await requesterMember.voice.setMute(true);
      await requesterMember.voice.setDeaf(true);
      await requesterMember.voice.setChannel(targetChannelId);
    } catch (error) {
      console.error(
        "Spectate accept could not complete Discord voice operations",
        error
      );
      await interaction.reply({
        content:
          "Spectate setup failed. Some roles or mute/deaf settings may have changed; check the user's voice state before retrying.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    for (const [id, request] of this.pendingRequests) {
      if (request.requesterId === pending.requesterId)
        this.pendingRequests.delete(id);
    }
    this.activeSpectates.set(pending.requesterId, {
      guildId: guild.id,
      targetId: pending.targetId,
      channelId: targetChannelId,
      expiresAt: Date.now() + REJOIN_TTL_MS,
    });

    await interaction.reply({
      content:
        "Spectate request accepted and user moved. Rejoin is available for one hour.",
      flags: MessageFlags.Ephemeral,
    });
  }

  private findPendingRequest(
    requesterId: string,
    targetId: string,
    guildId: string
  ): PendingRequest | null {
    for (const request of this.pendingRequests.values()) {
      if (
        request.requesterId === requesterId &&
        request.targetId === targetId &&
        request.guildId === guildId &&
        request.expiresAt > Date.now()
      ) {
        return request;
      }
    }
    return null;
  }

  private async handleStatus(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    const guildId = interaction.guild!.id;
    const active = this.activeSpectates.get(interaction.user.id);
    const pending = [...this.pendingRequests.values()].filter(
      (request) =>
        request.requesterId === interaction.user.id &&
        request.guildId === guildId
    );
    const lines = pending.map(
      (request) =>
        `Awaiting approval from <@${request.targetId}> for <#${request.channelId}> · expires <t:${Math.floor(request.expiresAt / 1000)}:R>.`
    );
    if (active?.guildId === guildId) {
      lines.push(
        `Approved for <#${active.channelId}> · rejoin expires <t:${Math.floor(active.expiresAt / 1000)}:R>. Use action:rejoin or action:stop.`
      );
    }
    await interaction.reply({
      content:
        lines.join("\n") ||
        "No pending or active spectate request. Use /spectate action:request to begin, or action:stop to remove a remaining spectator role.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  private async handleRejoin(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    const guild = interaction.guild!;
    const requesterId = interaction.user.id;
    if (this.acceptingUsers.has(requesterId)) {
      await DiscordUtil.reply(
        interaction,
        "Your spectate request is being processed. Check status before retrying.",
        true
      );
      return;
    }
    const active = this.activeSpectates.get(requesterId);
    if (
      !active ||
      active.guildId !== guild.id ||
      active.expiresAt <= Date.now()
    ) {
      await DiscordUtil.reply(
        interaction,
        "No active spectate session found (or it expired)."
      );
      if (active?.guildId === guild.id)
        this.activeSpectates.delete(requesterId);
      return;
    }

    const target = await guild.members.fetch(active.targetId).catch(() => null);
    if (
      !this.isCaptainOrClanLeader(target) ||
      this.getMemberVoiceChannelId(target) !== active.channelId
    ) {
      this.activeSpectates.delete(requesterId);
      await DiscordUtil.reply(
        interaction,
        "The approving leader or voice channel changed. Request spectating again. Use action:stop to remove any remaining spectator role.",
        true
      );
      return;
    }
    const member = await guild.members.fetch(requesterId).catch(() => null);
    if (!member || !member.voice?.channel?.id) {
      await DiscordUtil.reply(
        interaction,
        "Join any voice channel first, then run `/spectate rejoin`."
      );
      return;
    }

    const spectatorRoleId = ConfigManager.getConfig().roles.spectatorRole;
    try {
      await DiscordUtil.assignRole(member, spectatorRoleId);
      await member.voice.setMute(true);
      await member.voice.setDeaf(true);
      await member.voice.setChannel(active.channelId);
    } catch (error) {
      console.error("Spectate rejoin partially failed", error);
      await DiscordUtil.reply(
        interaction,
        "Could not complete spectate rejoin. Some Discord role or voice changes may have succeeded; please contact an organiser.",
        true
      );
      return;
    }

    await DiscordUtil.reply(
      interaction,
      "Rejoined your spectate channel.",
      true
    );
  }

  private async handleStop(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    const guild = interaction.guild!;
    if (this.acceptingUsers.has(interaction.user.id)) {
      await DiscordUtil.reply(
        interaction,
        "Your spectate request is being processed. Check status before stopping.",
        true
      );
      return;
    }
    const member = await guild.members
      .fetch(interaction.user.id)
      .catch(() => null);
    if (!member || !member.voice?.channel?.id) {
      await DiscordUtil.reply(
        interaction,
        "Join a voice channel and then use `/spectate stop`."
      );
      return;
    }

    const spectatorRoleId = ConfigManager.getConfig().roles.spectatorRole;
    if (!member.roles.cache.has(spectatorRoleId)) {
      await DiscordUtil.reply(
        interaction,
        "You do not have the spectator role."
      );
      return;
    }

    try {
      await member.voice.setMute(false);
      await member.voice.setDeaf(false);
      await DiscordUtil.removeRole(member, spectatorRoleId);
    } catch (error) {
      console.error("Spectate stop partially failed", error);
      await DiscordUtil.reply(
        interaction,
        "Spectate stop was incomplete; ask an organiser to check your mute/deaf and role state before retrying.",
        true
      );
      return;
    }
    if (this.activeSpectates.get(interaction.user.id)?.guildId === guild.id)
      this.activeSpectates.delete(interaction.user.id);

    await DiscordUtil.reply(interaction, "Spectating stopped.", true);
  }
}
