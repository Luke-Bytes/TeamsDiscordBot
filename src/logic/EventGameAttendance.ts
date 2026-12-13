import type { EventGame, EventTeam } from "@prisma/client";
import {
  ChannelType,
  GatewayIntentBits,
  PermissionFlagsBits as P,
  type Guild,
  type GuildMember,
  type ChatInputCommandInteraction,
} from "discord.js";
import { fetchGuildMembers } from "../util/DiscordFailures";
import { prismaClient } from "../database/prismaClient";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { presentationText } from "../util/DiscordPresentation";
import { EventRequestError } from "./EventRequestError";
import { liveRoster } from "./EventGameRoster";
import { rosterLocked, verifiedRosterTeam } from "./EventGameRosterState";
import { gameRooms } from "./EventGameRoomState";
import {
  eventTeamOverwrites,
  loadGuildResources,
  parseCheckpoint,
  sameOverwrites,
  reservedResource,
} from "./EventTeamDiscordResources";
import {
  ownedIds,
  validChannel,
  validOrganiser,
  validRole,
} from "./EventTeamDiscordPreflight";

const unavailable = () =>
  new EventRequestError(
    "Event attendance is unavailable: verify the saved team and side channels."
  );

export async function attendanceResources(guild: Guild, db = prismaClient) {
  const [ctx, teams] = await Promise.all([
    loadGuildResources(guild, db),
    db.eventTeam.findMany({
      where: { event: { guildId: guild.id } },
      include: {
        event: {
          select: {
            id: true,
            guildId: true,
            state: true,
            teamsConfirmedAt: true,
            draft: { select: { status: true } },
          },
        },
      },
    }),
  ]);
  const owned = ownedIds(teams);
  function teamFor(game: EventGame, teamId: string) {
    const team = teams.find(
      (t) => t.id === teamId && t.eventId === game.eventId && !t.deletedAt
    );
    const role = team?.discordRoleId && ctx.roles.get(team.discordRoleId);
    const delivery = game.deliveries.find((d) => d.teamId === teamId);
    if (
      !team ||
      !role ||
      delivery?.roleId !== role.id ||
      delivery.channelId !== team.discordTextChannelId ||
      !["OPEN", "CLOSED"].includes(team.event.state) ||
      parseCheckpoint(team.resourceOperation).pending ||
      !validOrganiser(ctx, owned) ||
      !validRole(ctx, team, role, owned, teams)
    )
      throw unavailable();
    return team;
  }
  function permanent(team: EventTeam, kind: "text" | "voice") {
    const id =
      kind === "text" ? team.discordTextChannelId : team.discordVoiceChannelId;
    const channel = id && ctx.channels.get(id);
    if (
      !channel ||
      !ctx.category ||
      !ctx.organiser ||
      !team.discordRoleId ||
      !validChannel(ctx, kind, channel, owned) ||
      ctx.gameRoomChannelIds.has(channel.id) ||
      !("parentId" in channel) ||
      channel.parentId !== ctx.category.id ||
      !sameOverwrites(
        channel,
        eventTeamOverwrites(
          guild.id,
          team.discordRoleId,
          ctx.organiser.id,
          ctx.bot.id,
          kind
        )
      ) ||
      !channel
        .permissionsFor(ctx.bot)
        ?.has(kind === "text" ? P.ViewChannel | P.SendMessages : P.ViewChannel)
    )
      throw unavailable();
    return channel;
  }
  function sideRoom(game: EventGame, teamId: string, kind: "text" | "voice") {
    const side = game.sides.find((s) =>
      s.teams.some((t) => t.teamId === teamId)
    );
    const room =
      side && gameRooms(game).find((r) => r.key === side.id + ":" + kind);
    if (!room) return null;
    const expected = side.teams.map(
      (t) => teamFor(game, t.teamId).discordRoleId!
    );
    const channel = room.channelId && ctx.channels.get(room.channelId);
    const roles = room.channelId && ctx.gameRoomRoles.get(room.channelId);
    if (
      !channel ||
      !roles ||
      owned.has(channel.id) ||
      room.kind !== kind ||
      roles.size !== expected.length ||
      !expected.every((id) => roles.has(id))
    )
      throw unavailable();
    return channel;
  }
  return { teams, teamFor, permanent, sideRoom };
}

type LiveRosterRow = Awaited<ReturnType<typeof liveRoster>>[number];

export async function teamAttendance(
  guild: Guild,
  game: EventGame,
  teamId: string,
  resources: Awaited<ReturnType<typeof attendanceResources>>,
  live?: LiveRosterRow
) {
  if (!rosterLocked(game))
    throw new EventRequestError("Lock the roster with /event-game lock first.");
  if (game.sides.length && !game.teamIds.includes(teamId))
    throw new EventRequestError("This team is not selected to play.");
  if (!verifiedRosterTeam(game, teamId))
    throw new EventRequestError("This team's locked roster is incomplete.");
  const team = resources.teamFor(game, teamId);
  const text = resources.permanent(team, "text");
  const voice =
    resources.sideRoom(game, teamId, "voice") ??
    resources.permanent(team, "voice");
  if (
    text.type !== ChannelType.GuildText ||
    voice.type !== ChannelType.GuildVoice ||
    !guild.available ||
    !guild.client.isReady() ||
    !guild.client.options.intents.has(GatewayIntentBits.GuildVoiceStates)
  )
    throw unavailable();
  const row = live ?? (await liveRoster(guild, game, [teamId]))[0];
  if (!row || row.teamId !== teamId) throw unavailable();
  const valid = row.expected.filter((p) => !row.inconsistent.includes(p));
  const absent = valid.filter(
    (p) => guild.voiceStates.cache.get(p.discordUserId)?.channelId !== voice.id
  );
  const members = await fetchGuildMembers(
    guild,
    absent.map((p) => p.discordUserId)
  );
  // Re-read voice state after member retrieval. Failed member evidence is not absence.
  if (!guild.available || !guild.client.isReady()) throw unavailable();
  const present = valid.filter(
    (p) => guild.voiceStates.cache.get(p.discordUserId)?.channelId === voice.id
  );
  const unknown = valid.filter(
    (p) =>
      !present.includes(p) &&
      members.get(p.discordUserId)?.status !== "fulfilled"
  );
  const inaccessible = valid.filter((p) => {
    if (present.includes(p) || unknown.includes(p)) return false;
    const member = members.get(p.discordUserId);
    return (
      member?.status !== "fulfilled" ||
      !member.value?.roles.cache.has(team.discordRoleId!)
    );
  });
  const missing = valid.filter(
    (p) =>
      !present.includes(p) && !unknown.includes(p) && !inaccessible.includes(p)
  );
  const pingable = row.verified
    ? missing.filter((p) => !row.withdrawn.includes(p))
    : [];
  return {
    team,
    text,
    voice,
    row,
    present,
    missing,
    unknown,
    inaccessible,
    pingable,
  };
}

export function resolveAttendanceContext(
  games: EventGame[],
  channelTeams: Pick<
    EventTeam,
    "id" | "eventId" | "deletedAt" | "discordTextChannelId"
  >[],
  channelId: string
) {
  const contexts = games.flatMap((game) => {
    const teams = channelTeams.filter(
      (t) =>
        t.eventId === game.eventId &&
        !t.deletedAt &&
        t.discordTextChannelId === channelId &&
        (game.sides.length
          ? game.teamIds.includes(t.id)
          : game.deliveries.some((d) => d.teamId === t.id))
    );
    const rooms = gameRooms(game).filter(
      (r) => r.kind === "text" && r.channelId === channelId
    );
    return [
      ...teams.map((team) => ({ game, ids: [team.id], temporary: false })),
      ...rooms.flatMap((room) =>
        game.sides
          .filter((s) => room.key === s.id + ":text")
          .map((s) => ({
            game,
            ids: s.teams.map((t) => t.teamId),
            temporary: true,
          }))
      ),
    ];
  });
  if (contexts.length !== 1)
    throw new EventRequestError(
      "No unambiguous active game for this channel. Specify the game number or check channel ownership."
    );
  return contexts[0];
}

export async function eventMissing(
  interaction: ChatInputCommandInteraction,
  db = prismaClient
) {
  const guild = interaction.guild;
  if (!guild?.available || reservedResource(interaction.channelId))
    throw unavailable();
  if (interaction.options.getString("team"))
    throw new EventRequestError(
      "The Red/Blue option is only for normal Friendly Wars. Specify an event game number instead."
    );
  const number = interaction.options.getInteger("game");
  const event = { guildId: guild.id, state: { in: ["OPEN", "CLOSED"] } };
  const [games, channelTeams] = await Promise.all([
    db.eventGame.findMany({
      where: {
        event,
        status: { in: ["SCHEDULED", "IN_PROGRESS"] },
        ...(number === null ? {} : { number }),
      },
    }),
    db.eventTeam.findMany({
      where: { event, discordTextChannelId: interaction.channelId },
    }),
  ]);
  const { game, ids, temporary } = resolveAttendanceContext(
    games,
    channelTeams,
    interaction.channelId
  );
  const organiser = PermissionsUtil.hasRole(
    interaction.member as GuildMember,
    "organiserRole"
  );
  if (!organiser) {
    const member = await db.eventTeamMembership.findFirst({
      where: {
        eventId: game.eventId,
        teamId: { in: ids },
        signup: { discordUserId: interaction.user.id, status: "CONFIRMED" },
      },
    });
    if (!member)
      throw new EventRequestError(
        "Only current team members or organisers may check attendance."
      );
  }
  const resources = await attendanceResources(guild, db);
  for (const id of ids) {
    const team = resources.teamFor(game, id);
    const channel = temporary
      ? resources.sideRoom(game, id, "text")
      : resources.permanent(team, "text");
    if (channel?.id !== interaction.channelId) throw unavailable();
  }
  if (!rosterLocked(game))
    throw new EventRequestError("Lock the roster with /event-game lock first.");
  const live = await liveRoster(guild, game, ids, db);
  const lines = [
    `**Game #${game.number} — attendance**`,
    "Manual attendance checks do not ping players.",
  ];
  for (const id of ids) {
    const team = resources.teamFor(game, id);
    try {
      const a = await teamAttendance(
        guild,
        game,
        id,
        resources,
        live.find((r) => r.teamId === id)
      );
      const names = (players: typeof a.missing) =>
        players
          .map((p) =>
            presentationText(p.minecraftUsername.replace(/\s+/g, " "))
          )
          .join(", ") || "None";
      lines.push(
        `**${presentationText(a.team.name)}** — ${a.present.length}/${a.row.expected.length} present · <#${a.voice.id}>\nMissing: ${names(a.missing)}\nWithdrawn: ${a.row.verified ? names(a.row.withdrawn) : "Unknown"}\nSubstitutes: ${a.row.verified ? names(a.row.substitutes) : "Unknown"}\nInconsistent identities: ${names(a.row.inconsistent)}\nVoice/member evidence unknown: ${names(a.unknown)}\nNot in server or missing team access: ${names(a.inaccessible)}`
      );
    } catch (error) {
      if (!(error instanceof EventRequestError)) throw error;
      lines.push(`**${presentationText(team.name)}** — ${error.message}`);
    }
  }
  return lines.join("\n\n");
}
