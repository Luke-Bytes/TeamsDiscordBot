import {
  ChannelType,
  GatewayIntentBits,
  PermissionFlagsBits as P,
  type Guild,
  type GuildBasedChannel,
} from "discord.js";
import type { StandaloneEvent } from "@prisma/client";
import { ConfigManager } from "../ConfigManager";
import { eventService } from "./EventService";
import { eventTeamService } from "./EventTeamService";
import { EventRequestError } from "./EventRequestError";
import { escapeText } from "../util/Utils";
import { discordErrorCode, fetchGuildMember } from "../util/DiscordFailures";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { reservedResource } from "./EventTeamDiscordResources";
import { eventGameService } from "./EventGameService";
import { gameRooms, roomAuditAction } from "./EventGameRoomState";

import { claimEventVoiceMove } from "./EventVoiceMoveClaim";
import { guestRoster } from "./EventGameRosterState";
export { claimEventVoiceMove } from "./EventVoiceMoveClaim";

/** Resolve persisted side voice rooms, including terminal games awaiting cleanup. */
async function sideVoiceSources(
  guild: Guild,
  eventId: string,
  teams: Awaited<ReturnType<typeof eventTeamService.list>>
) {
  const games = await eventGameService.list(guild.id, eventId, {
    audit: { some: { action: roomAuditAction } },
  });
  const permanent = new Set(
    teams.flatMap((team) => [
      team.discordVoiceChannelId,
      team.discordTextChannelId,
      team.discordRoleId,
    ])
  );
  const rooms = games.flatMap((game) =>
    gameRooms(game).map((room) => ({ game, room }))
  );
  const counts = new Map<string, number>();
  for (const { room } of rooms) {
    if (room.channelId)
      counts.set(room.channelId, (counts.get(room.channelId) ?? 0) + 1);
  }
  const sources = new Map<string, Set<string>>();
  const guests = new Map<
    string,
    {
      channelId: string;
      discordUserId: string;
      minecraftUUID: string;
      teamId: string;
    }[]
  >();
  for (const { game, room } of rooms) {
    const id = room.channelId;
    if (
      room.kind !== "voice" ||
      !id ||
      counts.get(id) !== 1 ||
      permanent.has(id) ||
      reservedResource(id)
    )
      continue;
    const side = game.sides.find((s) => room.key === s.id + ":voice");
    if (!side) continue;
    const channel = await guild.channels
      .fetch(id, { force: true })
      .catch(() => null);
    if (
      !channel ||
      channel.type !== ChannelType.GuildVoice ||
      channel.guild.id !== guild.id ||
      channel.parentId !== room.categoryId
    )
      continue;
    for (const team of teams) {
      if (
        !side.teams.some((t) => t.teamId === team.id) ||
        !team.discordRoleId ||
        !room.roleIds.includes(team.discordRoleId)
      )
        continue;
      const ids = sources.get(team.id) ?? new Set<string>();
      ids.add(id);
      sources.set(team.id, ids);
    }
    for (const guest of guestRoster(game, side.id)) {
      if (!room.memberIds?.includes(guest.discordUserId)) continue;
      const entries = guests.get(guest.signupId) ?? [];
      entries.push({
        channelId: id,
        discordUserId: guest.discordUserId,
        minecraftUUID: guest.minecraftUUID,
        teamId: guest.teamId,
      });
      guests.set(guest.signupId, entries);
    }
  }
  return { sources, guests };
}

/** Start gathers confirmed assigned members from any voice; end returns them from their own team or side VC. */
export async function moveEventVoice(
  guild: Guild,
  event: StandaloneEvent,
  direction: "start" | "end",
  actor: string
) {
  if (event.guildId !== guild.id || !["OPEN", "CLOSED"].includes(event.state))
    throw new EventRequestError(
      "Voice moves are only available for active events in this server."
    );
  const release = claimEventVoiceMove(guild.id, event.id);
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
    const baseline = await eventService.get(guild.id, event.id);
    if (
      baseline.revision !== event.revision ||
      !["OPEN", "CLOSED"].includes(baseline.state)
    )
      throw new EventRequestError(
        "The event changed before the move. Refresh and retry."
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
    const sideSources =
      direction === "end"
        ? await sideVoiceSources(guild, event.id, teams)
        : {
            sources: new Map<string, Set<string>>(),
            guests: new Map<
              string,
              {
                channelId: string;
                discordUserId: string;
                minecraftUUID: string;
                teamId: string;
              }[]
            >(),
          };
    const organiser = await fetchGuildMember(guild, actor);
    if (!organiser || !PermissionsUtil.hasRole(organiser, "organiserRole"))
      throw new EventRequestError(
        "You no longer have permission to move event players."
      );
    const seen = new Set<string>();
    const results: string[] = [];
    let moved = 0,
      failed = 0,
      skipped = 0,
      already = 0,
      unconfirmed = 0,
      unavailableTeams = 0;
    let interrupted = false;
    let permissionLost = false;
    let botPermissionLost = false;
    for (const team of teams) {
      const name = escapeText(team.name);
      const id = team.discordVoiceChannelId;
      const channel =
        id && !reservedResource(id) && channelCounts.get(id) === 1
          ? await guild.channels.fetch(id).catch(() => null)
          : null;
      const validTeamChannel =
        channel?.type === ChannelType.GuildVoice &&
        channel.guild.id === guild.id
          ? channel
          : null;
      if (direction === "start" && !validTeamChannel) {
        unavailableTeams++;
        results.push(
          `**${name}** — team VC unavailable; use /event team sync.`
        );
        continue;
      }
      const allowedSources =
        sideSources.sources.get(team.id) ?? new Set<string>();
      if (validTeamChannel) allowedSources.add(validTeamChannel.id);
      const to = direction === "start" ? validTeamChannel : picking;
      if (!to || to.type !== ChannelType.GuildVoice)
        throw new EventRequestError(
          "The destination voice channel is unavailable."
        );
      let teamMoved = 0,
        teamSkipped = 0,
        teamAlready = 0,
        teamFailed = 0,
        teamUnconfirmed = 0;
      for (const membership of team.memberships) {
        const row = confirmed.get(membership.signupId);
        if (!row || seen.has(row.discordUserId)) continue;
        seen.add(row.discordUserId);
        const playerSources = new Set(allowedSources);
        for (const guest of sideSources.guests.get(row.id) ?? []) {
          if (
            guest.teamId === team.id &&
            guest.discordUserId === row.discordUserId &&
            guest.minecraftUUID.toLowerCase() ===
              row.minecraftUUID?.toLowerCase()
          )
            playerSources.add(guest.channelId);
        }
        const source = guild.voiceStates.cache.get(row.discordUserId);
        if (source?.channelId === to.id) {
          teamAlready++;
          continue;
        }
        if (
          !source?.channelId ||
          (direction === "end" && !playerSources.has(source.channelId))
        ) {
          teamSkipped++;
          continue;
        }
        try {
          const member =
            source.member ?? (await fetchGuildMember(guild, row.discordUserId));
          if (!member) {
            teamSkipped++;
            continue;
          }
          const expectedParent = to.parentId;
          const destination: GuildBasedChannel | null = await guild.channels
            .fetch(to.id, { force: true })
            .catch(() => null);
          const currentOrganiser = await fetchGuildMember(guild, actor).catch(
            () => null
          );
          if (
            !currentOrganiser ||
            !PermissionsUtil.hasRole(currentOrganiser, "organiserRole")
          ) {
            permissionLost = true;
            interrupted = true;
            break;
          }
          const sourceId = guild.voiceStates.cache.get(
            row.discordUserId
          )?.channelId;
          const [bot, sourceChannel] = await Promise.all([
            guild.members.fetchMe({ force: true }).catch(() => null),
            sourceId
              ? guild.channels
                  .fetch(sourceId, { force: true })
                  .catch(() => null)
              : Promise.resolve(null),
          ]);
          const latest = await eventService
            .get(guild.id, event.id)
            .catch(() => null);
          const current = guild.voiceStates.cache.get(row.discordUserId);
          if (
            !latest ||
            latest.revision !== baseline.revision ||
            !["OPEN", "CLOSED"].includes(latest.state) ||
            !guild.available ||
            !guild.client.isReady()
          ) {
            interrupted = true;
            break;
          }
          if (current?.channelId === to.id) {
            teamAlready++;
            continue;
          }
          if (
            !current?.channelId ||
            (direction === "end" && !playerSources.has(current.channelId))
          ) {
            teamSkipped++;
            continue;
          }
          if (
            !destination ||
            destination.type !== ChannelType.GuildVoice ||
            destination.guild.id !== guild.id ||
            destination.id !== to.id ||
            destination.parentId !== expectedParent ||
            !destination.permissionsFor(member)?.has(P.Connect | P.ViewChannel)
          ) {
            teamFailed++;
            continue;
          }
          if (
            !bot ||
            !sourceChannel ||
            sourceChannel.id !== current.channelId ||
            sourceChannel.guild.id !== guild.id ||
            (sourceChannel.type !== ChannelType.GuildVoice &&
              sourceChannel.type !== ChannelType.GuildStageVoice) ||
            !sourceChannel.permissionsFor(bot)?.has(P.MoveMembers) ||
            !destination.permissionsFor(bot)?.has(P.Connect | P.MoveMembers)
          ) {
            botPermissionLost = true;
            interrupted = true;
            break;
          }
          try {
            await member.voice.setChannel(destination);
            teamMoved++;
          } catch (error) {
            console.warn(
              `event=event.voice.move outcome=unconfirmed code=${discordErrorCode(error) ?? "other"}`
            );
            teamUnconfirmed++;
          }
        } catch (error) {
          console.warn(
            `event=event.voice.preflight outcome=failed code=${discordErrorCode(error) ?? "other"}`
          );
          teamFailed++;
        }
      }
      moved += teamMoved;
      skipped += teamSkipped;
      already += teamAlready;
      failed += teamFailed;
      unconfirmed += teamUnconfirmed;
      const skipLabel =
        direction === "start" ? "not in voice" : "not in team/side VC";
      results.push(
        `**${name}** — ${teamMoved} moved, ${teamAlready} already there, ${teamSkipped} ${skipLabel}${teamFailed ? `, ${teamFailed} failed` : ""}${teamUnconfirmed ? `, ${teamUnconfirmed} unconfirmed` : ""}.`
      );
      if (interrupted) break;
    }
    return [
      `Event voice move: ${direction === "start" ? "to team VCs" : "back to team picking"}`,
      `${moved} moved · ${already} already there · ${skipped} ${direction === "start" ? "not in voice" : "not in team/side VC"} · ${failed} failed · ${unconfirmed} unconfirmed`,
      unavailableTeams ? `${unavailableTeams} team VC(s) unavailable.` : "",
      permissionLost
        ? "Organiser permission could not be verified. Remaining players were not moved."
        : "",
      botPermissionLost
        ? "Bot voice permissions or source access could not be verified. Remaining players were not moved. Check permissions before retrying."
        : "",
      interrupted && !permissionLost && !botPermissionLost
        ? "The event or server changed, or could not be verified. Remaining players were not moved. Review the roster before retrying."
        : "",
      unconfirmed
        ? "Check current voice connections before retrying unconfirmed moves."
        : "",
      ...results,
    ]
      .filter(Boolean)
      .join("\n");
  } finally {
    release();
  }
}
