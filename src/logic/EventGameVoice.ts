import type { EventGame } from "@prisma/client";
import {
  ChannelType,
  GatewayIntentBits,
  PermissionFlagsBits as P,
  type Guild,
  type VoiceChannel,
} from "discord.js";
import { ConfigManager } from "../ConfigManager";
import { prismaClient } from "../database/prismaClient";
import { eventGameService } from "./EventGameService";
import { EventRequestError } from "./EventRequestError";
import { attendanceResources } from "./EventGameAttendance";
import { currentRosterEligibility } from "./EventGameRoster";
import {
  effectiveRoster,
  rosterLocked,
  sameRosterIdentity,
} from "./EventGameRosterState";
import { syncEventGameRooms } from "./EventGameRooms";
import { eventService } from "./EventService";
import { claimEventVoiceMove } from "./EventVoiceMoveClaim";
import { fetchGuildMember } from "../util/DiscordFailures";
import { PermissionsUtil } from "../util/PermissionsUtil";

export async function moveGameVoice(
  guild: Guild,
  initial: EventGame,
  actor: string,
  direction: "sides" | "back"
) {
  const release = claimEventVoiceMove(guild.id, initial.eventId);
  try {
    if (
      !guild.available ||
      !guild.client.isReady() ||
      !guild.client.options.intents.has(GatewayIntentBits.GuildVoiceStates)
    )
      throw new EventRequestError(
        "Server voice state is unavailable. Retry when connected."
      );
    let game = await eventGameService.get(
      guild.id,
      initial.eventId,
      initial.number
    );
    if (game.id !== initial.id || game.revision !== initial.revision)
      throw new EventRequestError(
        "The game changed before the move. Refresh and retry."
      );
    const event = await eventService.get(guild.id, game.eventId);
    if (!["OPEN", "CLOSED"].includes(event.state))
      throw new EventRequestError(
        "Voice moves are only available for active events."
      );
    if (!rosterLocked(game) || game.sides.length < 2)
      throw new EventRequestError(
        "Lock the roster and select sides before moving players."
      );
    if (direction === "sides") {
      if (!["SCHEDULED", "IN_PROGRESS"].includes(game.status))
        throw new EventRequestError("This game has finished.");
      const prepared = await syncEventGameRooms(
        guild,
        game,
        actor,
        false,
        undefined,
        release
      );
      if (prepared.incomplete)
        throw new EventRequestError(
          "Room preparation is incomplete. Retry /event-game rooms before moving."
        );
      game = await eventGameService.get(guild.id, game.eventId, game.number);
    }
    const baseline = await eventService.get(guild.id, game.eventId);
    if (!["OPEN", "CLOSED"].includes(baseline.state))
      throw new EventRequestError("The event is no longer active.");
    const [resources, rows] = await Promise.all([
      attendanceResources(guild),
      currentRosterEligibility(prismaClient, game),
    ]);
    const checked = await eventGameService.get(
      guild.id,
      game.eventId,
      game.number
    );
    if (checked.revision !== game.revision)
      throw new EventRequestError(
        "The game changed while preparing the move. Retry."
      );
    const channels = new Map<string, VoiceChannel>();
    let unavailableRooms = 0;
    for (const side of game.sides) {
      let channel: ReturnType<typeof resources.sideRoomFor>;
      try {
        channel = resources.sideRoomFor(game, side.id, "voice");
      } catch (error) {
        if (direction !== "back") throw error;
        unavailableRooms++;
        continue;
      }
      if (!channel && direction === "back") continue;
      if (!channel || channel.type !== ChannelType.GuildVoice)
        throw new EventRequestError(
          "A saved side VC is unavailable. Check /event-game rooms."
        );
      channels.set(side.id, channel);
    }
    if (!channels.size)
      throw new EventRequestError(
        unavailableRooms
          ? "No saved side VCs could be verified. Review /event-game rooms."
          : "No saved side VCs remain."
      );
    const pickingId = ConfigManager.getConfig().channels.teamPickingVC;
    const picking =
      direction === "back" && pickingId
        ? await guild.channels.fetch(pickingId, { force: true })
        : null;
    if (
      direction === "back" &&
      (!picking ||
        picking.type !== ChannelType.GuildVoice ||
        picking.guild.id !== guild.id ||
        [...channels.values()].some((channel) => channel.id === picking.id))
    )
      throw new EventRequestError(
        "The configured team-picking VC is unavailable."
      );
    const organiser = await fetchGuildMember(guild, actor);
    if (!organiser || !PermissionsUtil.hasRole(organiser, "organiserRole"))
      throw new EventRequestError(
        "You no longer have permission to move event players."
      );
    const eligible = rows.flatMap((row) => row.eligible);
    const roster = effectiveRoster(game).filter((p) => channels.has(p.sideId));
    const targets = direction === "sides" ? roster : eligible;
    const sources = new Set(
      [...channels.values()].map((channel) => channel.id)
    );
    const seen = new Set<string>();
    let moved = 0,
      already = 0,
      skipped = 0,
      failed = 0,
      unverified = 0,
      unconfirmed = 0,
      interrupted = false;
    let permissionLost = false;
    let botPermissionLost = false;
    for (const player of targets) {
      if (seen.has(player.discordUserId)) continue;
      seen.add(player.discordUserId);
      const to = direction === "sides" ? channels.get(player.sideId) : picking;
      if (!to || to.type !== ChannelType.GuildVoice) continue;
      const source = guild.voiceStates.cache.get(player.discordUserId);
      if (
        direction === "back" &&
        !sources.has(source?.channelId ?? "") &&
        !(
          source?.channelId === to.id &&
          roster.some((p) => sameRosterIdentity(p, player))
        )
      )
        continue;
      if (!eligible.some((p) => sameRosterIdentity(p, player))) {
        unverified++;
        continue;
      }
      if (source?.channelId === to.id) {
        already++;
        continue;
      }
      if (!source?.channelId) {
        skipped++;
        continue;
      }
      try {
        const member =
          source.member ??
          (await fetchGuildMember(guild, player.discordUserId));
        if (!member) {
          skipped++;
          continue;
        }
        const expectedParent = to.parentId;
        const destination = await guild.channels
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
          player.discordUserId
        )?.channelId;
        const [bot, sourceChannel] = await Promise.all([
          guild.members.fetchMe({ force: true }).catch(() => null),
          sourceId
            ? guild.channels.fetch(sourceId, { force: true }).catch(() => null)
            : Promise.resolve(null),
        ]);
        const [latest, latestGame] = await Promise.all([
          eventService.get(guild.id, game.eventId).catch(() => null),
          eventGameService
            .get(guild.id, game.eventId, game.number)
            .catch(() => null),
        ]);
        const current = guild.voiceStates.cache.get(player.discordUserId);
        if (
          !latest ||
          !latestGame ||
          latest.revision !== baseline.revision ||
          !["OPEN", "CLOSED"].includes(latest.state) ||
          latestGame.id !== game.id ||
          latestGame.revision !== game.revision ||
          !guild.available ||
          !guild.client.isReady()
        ) {
          interrupted = true;
          break;
        }
        if (current?.channelId === to.id) {
          already++;
          continue;
        }
        if (
          !current?.channelId ||
          (direction === "back" && !sources.has(current.channelId))
        ) {
          skipped++;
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
          failed++;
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
          moved++;
        } catch {
          unconfirmed++;
        }
      } catch {
        failed++;
      }
    }
    return [
      `Game #${game.number} — ${direction === "sides" ? "Move to sides" : "Return to team picking"}`,
      `${moved} moved · ${already} already there · ${skipped} ${direction === "back" ? "not in side VC" : "not connected"} · ${failed} failed · ${unverified} no longer eligible · ${unconfirmed} unconfirmed`,
      permissionLost
        ? "Organiser permission could not be verified. Remaining players were not moved."
        : "",
      botPermissionLost
        ? "Bot voice permissions or source access could not be verified. Remaining players were not moved. Check permissions before retrying."
        : "",
      interrupted && !permissionLost && !botPermissionLost
        ? "The event, game or server changed, or could not be verified. Remaining players were not moved. Review the roster before retrying."
        : "",
      unconfirmed
        ? "Check current voice connections before retrying unconfirmed moves."
        : "",
      unavailableRooms
        ? `${unavailableRooms} saved side VC(s) could not be verified. Occupants of those rooms were not moved; review room ownership before retrying.`
        : "",
      direction === "sides"
        ? "Players who are not in voice can join their assigned VC later."
        : "Only confirmed players in this game's side VCs were moved.",
    ]
      .filter(Boolean)
      .join("\n");
  } finally {
    release();
  }
}
