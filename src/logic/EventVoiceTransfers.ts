import { ChannelType, GatewayIntentBits, type Guild } from "discord.js";
import type { StandaloneEvent } from "@prisma/client";
import { ConfigManager } from "../ConfigManager";
import { eventService } from "./EventService";
import { eventTeamService } from "./EventTeamService";
import { EventRequestError } from "./EventRequestError";
import { escapeText } from "../util/Utils";
import { reservedResource } from "./EventTeamDiscordResources";

const movingGuilds = new Set<string>();

/** Start gathers confirmed assigned members from any voice channel; end returns them from their own team VC. */
export async function moveEventVoice(
  guild: Guild,
  event: StandaloneEvent,
  direction: "start" | "end"
) {
  if (event.guildId !== guild.id || !["OPEN", "CLOSED"].includes(event.state))
    throw new EventRequestError(
      "Voice moves are only available for active events in this server."
    );
  if (movingGuilds.has(guild.id))
    throw new EventRequestError(
      "An event voice move is already running. Try again when it finishes."
    );
  movingGuilds.add(guild.id);
  try {
    if (
      !guild.available ||
      !guild.client.isReady() ||
      !guild.client.options.intents.has(GatewayIntentBits.GuildVoiceStates)
    )
      throw new EventRequestError(
        "Server voice state is unavailable. Try again."
      );
    const pickingId = ConfigManager.getConfig().channels.teamPickingVC;
    const picking =
      direction === "end" && pickingId
        ? await guild.channels.fetch(pickingId).catch(() => null)
        : null;
    if (
      direction === "end" &&
      (!picking ||
        picking.type !== ChannelType.GuildVoice ||
        picking.guild.id !== guild.id)
    )
      throw new EventRequestError(
        "The configured team-picking voice channel is unavailable."
      );
    const [teams, rows] = await Promise.all([
      eventTeamService.list(guild.id, event.id),
      eventService.roster(guild.id, event.id),
    ]);
    if (!teams.length)
      throw new EventRequestError("Create event teams before moving players.");
    const confirmed = new Map(
      rows
        .filter((row) => row.status === "CONFIRMED")
        .map((row) => [row.id, row])
    );
    const channelCounts = new Map<string, number>();
    for (const team of teams) {
      const id = team.discordVoiceChannelId;
      if (id) channelCounts.set(id, (channelCounts.get(id) ?? 0) + 1);
    }
    const seen = new Set<string>();
    const results: string[] = [];
    let moved = 0,
      failed = 0,
      skipped = 0,
      already = 0;
    for (const team of teams) {
      const name = escapeText(team.name);
      const id = team.discordVoiceChannelId;
      const channel =
        id && !reservedResource(id) && channelCounts.get(id) === 1
          ? await guild.channels.fetch(id).catch(() => null)
          : null;
      if (
        !channel ||
        channel.type !== ChannelType.GuildVoice ||
        channel.guild.id !== guild.id
      ) {
        results.push(
          `**${name}** — team VC unavailable; use /event team sync.`
        );
        continue;
      }
      const to = direction === "start" ? channel : picking;
      if (!to || to.type !== ChannelType.GuildVoice)
        throw new EventRequestError(
          "The destination voice channel is unavailable."
        );
      let teamMoved = 0,
        teamSkipped = 0,
        teamAlready = 0,
        teamFailed = 0;
      for (const membership of team.memberships) {
        const row = confirmed.get(membership.signupId);
        if (!row || seen.has(row.discordUserId)) continue;
        seen.add(row.discordUserId);
        const source = guild.voiceStates.cache.get(row.discordUserId);
        if (source?.channelId === to.id) {
          teamAlready++;
          continue;
        }
        if (
          !source?.channelId ||
          (direction === "end" && source.channelId !== channel.id)
        ) {
          teamSkipped++;
          continue;
        }
        try {
          const member =
            source.member ?? (await guild.members.fetch(row.discordUserId));
          const current = guild.voiceStates.cache.get(row.discordUserId);
          if (!guild.available || !guild.client.isReady())
            throw new Error("Server voice state is unavailable.");
          if (current?.channelId === to.id) {
            teamAlready++;
            continue;
          }
          if (
            !current?.channelId ||
            (direction === "end" && current.channelId !== channel.id)
          ) {
            teamSkipped++;
            continue;
          }
          await member.voice.setChannel(to);
          teamMoved++;
        } catch (error) {
          console.warn("[events] Event voice move failed", error);
          teamFailed++;
        }
      }
      moved += teamMoved;
      skipped += teamSkipped;
      already += teamAlready;
      failed += teamFailed;
      const skipLabel =
        direction === "start" ? "not in voice" : "not in team VC";
      results.push(
        `**${name}** — ${teamMoved} moved, ${teamAlready} already there, ${teamSkipped} ${skipLabel}${teamFailed ? `, ${teamFailed} failed` : ""}.`
      );
    }
    return `Event voice move: ${direction === "start" ? "to team VCs" : "back to team picking"}\n${moved} moved · ${already} already there · ${skipped} ${direction === "start" ? "not in voice" : "not in team VC"} · ${failed} failed\n\n${results.join("\n")}`;
  } finally {
    movingGuilds.delete(guild.id);
  }
}
