import { ChannelType, type Guild } from "discord.js";
import type { StandaloneEvent } from "@prisma/client";
import { ConfigManager } from "../ConfigManager";
import { eventService } from "./EventService";
import { eventTeamService } from "./EventTeamService";
import { EventRequestError } from "./EventRequestError";
import { escapeText } from "../util/Utils";
import { reservedResource } from "./EventTeamDiscordResources";

const movingGuilds = new Set<string>();

/** Move only confirmed members of the selected event, from the exact source VC. */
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
    const pickingId = ConfigManager.getConfig().channels.teamPickingVC;
    const picking = pickingId
      ? await guild.channels.fetch(pickingId).catch(() => null)
      : null;
    if (
      !picking ||
      picking.type !== ChannelType.GuildVoice ||
      picking.guild.id !== guild.id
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
      skipped = 0;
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
      const from = direction === "start" ? picking : channel;
      const to = direction === "start" ? channel : picking;
      let teamMoved = 0,
        teamSkipped = 0,
        teamFailed = 0;
      for (const membership of team.memberships) {
        const row = confirmed.get(membership.signupId);
        if (!row || seen.has(row.discordUserId)) continue;
        seen.add(row.discordUserId);
        const member = from.members.get(row.discordUserId);
        if (!member || member.voice.channelId !== from.id) {
          teamSkipped++;
          continue;
        }
        try {
          await member.voice.setChannel(to);
          teamMoved++;
        } catch (error) {
          console.warn("[events] Event voice move failed", error);
          teamFailed++;
        }
      }
      moved += teamMoved;
      skipped += teamSkipped;
      failed += teamFailed;
      results.push(
        `**${name}** — ${teamMoved} moved, ${teamSkipped} not in source VC${teamFailed ? `, ${teamFailed} failed` : ""}.`
      );
    }
    return `Event voice move: ${direction === "start" ? "to team VCs" : "back to team picking"}\n${moved} moved · ${skipped} not in source VC · ${failed} failed\n\n${results.join("\n")}`;
  } finally {
    movingGuilds.delete(guild.id);
  }
}
