import { createHash } from "crypto";
import type { EventGame, EventGamePlayerSnapshot } from "@prisma/client";
import { REST, Routes, type Client, type Guild } from "discord.js";
import { prismaClient } from "../database/prismaClient";
import logger from "../util/Logger";
import { attachDiscordRateLimitLogging } from "../util/DiscordRateLimitLog";
import { attendanceResources, teamAttendance } from "./EventGameAttendance";
import { audit, eventGameService } from "./EventGameService";
import { currentRosterEligibility } from "./EventGameRoster";
import {
  effectiveRoster,
  rosterLocked,
  rosterLockAction,
  sameRosterIdentity,
  verifiedRosterTeam,
} from "./EventGameRosterState";
import { definitiveCreateFailure } from "./EventTeamDiscordResources";
import { gameRooms } from "./EventGameRoomState";
import { processEventGameIdentityReconciliation } from "./EventGameIdentityReconciliation";

const claimAction = "ATTENDANCE_REMINDER_CLAIM";
const outcomePrefix = "ATTENDANCE_REMINDER_";

export function reminderDue(game: EventGame, now: Date) {
  const remaining = game.scheduledAt.getTime() - now.getTime();
  return (
    game.status === "SCHEDULED" &&
    !game.result &&
    !game.actualStartAt &&
    rosterLocked(game) &&
    game.sides.length >= 2 &&
    remaining > 0 &&
    remaining <= 600_000
  );
}

export function reminderClaimed(game: EventGame, teamId: string) {
  return game.audit.some(
    (entry) => entry.action === claimAction && entry.next === teamId
  );
}

export async function claimAttendanceReminder(
  guildId: string,
  game: EventGame,
  teamId: string,
  players: EventGamePlayerSnapshot[],
  textId: string,
  voiceId: string,
  now = () => new Date()
) {
  return eventGameService.mutate(
    guildId,
    game.eventId,
    game.number,
    async (tx, latest) => {
      if (
        !reminderDue(latest, now()) ||
        latest.revision !== game.revision ||
        reminderClaimed(latest, teamId) ||
        !players.length ||
        !verifiedRosterTeam(latest, teamId)
      )
        return null;
      const side = latest.sides.find((s) =>
        s.teams.some((t) => t.teamId === teamId)
      );
      if (!side || !latest.teamIds.includes(teamId)) return null;
      const row = (await currentRosterEligibility(tx, latest)).find(
        (r) => r.teamId === teamId
      );
      const room = gameRooms(latest).find((r) => r.key === side.id + ":voice");
      if (
        !row?.canRead ||
        !row.team ||
        row.team.discordTextChannelId !== textId ||
        (room
          ? room.channelId !== voiceId
          : row.team.discordVoiceChannelId !== voiceId)
      )
        return null;
      const expected = effectiveRoster(latest).filter(
        (p) => p.teamId === teamId
      );
      if (
        !players.every(
          (p) =>
            expected.some((e) => sameRosterIdentity(p, e)) &&
            row.eligible.some((e) => sameRosterIdentity(p, e))
        )
      )
        return null;
      if (!reminderDue(latest, now())) return null;
      return tx.eventGame.update({
        where: { id: latest.id },
        data: {
          revision: { increment: 1 },
          audit: { push: audit(claimAction, "bot", null, undefined, teamId) },
        },
      });
    }
  );
}

export function attendanceReminderPayload(
  game: EventGame,
  attendance: Pick<
    Awaited<ReturnType<typeof teamAttendance>>,
    | "voice"
    | "row"
    | "present"
    | "missing"
    | "unknown"
    | "inaccessible"
    | "pingable"
  >,
  stillAbsent: (id: string) => boolean = () => true
) {
  const a = attendance;
  const all = [...new Set(a.pingable.map((p) => p.discordUserId))].filter(
    (id) => /^\d{17,20}$/.test(id) && stillAbsent(id)
  );
  if (!all.length) return null;
  const ids = all.slice(0, 70);
  const unknown =
    a.unknown.length + a.inaccessible.length + a.row.inconsistent.length;
  const content = [
    `**⏰ Game #${game.number} starts <t:${Math.floor(game.scheduledAt.getTime() / 1000)}:R>**`,
    ids.map((id) => `<@${id}>`).join(" "),
    `Please get online and join <#${a.voice.id}>.`,
    `${a.present.length}/${a.row.expected.length} present · ${a.missing.length} missing at the attendance check.`,
    unknown
      ? `${unknown} starter(s) have unverified identity, membership or access.`
      : "",
    a.row.withdrawn.length
      ? `${a.row.withdrawn.length} starter(s) withdrew their reaction; organisers should check replacements.`
      : "",
    all.length > ids.length
      ? `${all.length - ids.length} additional missing starter(s) not mentioned due to message limits.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return content.length <= 2000 ? { content, ids } : null;
}

const restByClient = new WeakMap<Client, REST>();
async function postReminder(
  guild: Guild,
  game: EventGame,
  teamId: string,
  channelId: string,
  payload: NonNullable<ReturnType<typeof attendanceReminderPayload>>
) {
  let rest = restByClient.get(guild.client);
  if (!rest) {
    if (!guild.client.token) throw new Error("Bot is not authenticated.");
    rest = new REST({ retries: 0, rejectOnRateLimit: () => true }).setToken(
      guild.client.token
    );
    attachDiscordRateLimitLogging(rest);
    restByClient.set(guild.client, rest);
  }
  const result = (await rest.post(Routes.channelMessages(channelId), {
    body: {
      content: payload.content,
      allowed_mentions: { parse: [], users: payload.ids },
      nonce: createHash("sha256")
        .update("attendance|" + game.id + "|" + teamId)
        .digest("hex")
        .slice(0, 24),
      enforce_nonce: true,
    },
  })) as { id?: string };
  if (!result.id) throw new Error("Missing reminder message ID.");
}

async function remindTeam(
  guild: Guild,
  game: EventGame,
  teamId: string,
  now: () => Date
) {
  const current = await eventGameService.get(
    guild.id,
    game.eventId,
    game.number
  );
  if (!reminderDue(current, now()) || reminderClaimed(current, teamId)) return;
  const first = await teamAttendance(
    guild,
    current,
    teamId,
    await attendanceResources(guild)
  );
  if (!first.pingable.length) return;
  const claim = await claimAttendanceReminder(
    guild.id,
    current,
    teamId,
    first.pingable,
    first.text.id,
    first.voice.id,
    now
  );
  if (!claim) return;
  // A claim is terminal for retry purposes, including if the process dies here.
  let outcome = "SKIPPED";
  try {
    const latest = await eventGameService.get(
      guild.id,
      game.eventId,
      game.number
    );
    if (!reminderDue(latest, now()) || latest.revision !== claim.revision)
      return;
    const fresh = await teamAttendance(
      guild,
      latest,
      teamId,
      await attendanceResources(guild)
    );
    const checked = await eventGameService.get(
      guild.id,
      game.eventId,
      game.number
    );
    if (
      !reminderDue(checked, now()) ||
      checked.revision !== latest.revision ||
      !guild.available ||
      !guild.client.isReady()
    )
      return;
    const payload = attendanceReminderPayload(
      checked,
      fresh,
      (id) => guild.voiceStates.cache.get(id)?.channelId !== fresh.voice.id
    );
    if (!payload) return;
    try {
      await postReminder(guild, checked, teamId, fresh.text.id, payload);
      outcome = "SENT";
    } catch (error) {
      outcome = definitiveCreateFailure(error) ? "FAILED" : "UNCERTAIN";
    }
  } finally {
    if (outcome !== "SENT")
      logger.warn(
        `[event-game] Attendance reminder ${outcome.toLowerCase()} game=${game.number}; no automatic resend`
      );
    await eventGameService.mutate(
      guild.id,
      game.eventId,
      game.number,
      async (tx, latest) =>
        tx.eventGame.update({
          where: { id: latest.id },
          data: {
            audit: {
              push: audit(
                outcomePrefix + outcome,
                "bot",
                null,
                undefined,
                teamId
              ),
            },
            revision: { increment: 1 },
          },
        })
    );
  }
}

const started = new WeakSet<Client>();
const scanning = new WeakSet<Client>();
const runningGuilds = new WeakMap<Client, Set<string>>();

export async function processEventGameReminders(
  client: Client,
  now = () => new Date()
) {
  if (scanning.has(client) || !client.isReady()) return;
  scanning.add(client);
  const running = runningGuilds.get(client) ?? new Set<string>();
  runningGuilds.set(client, running);
  const groups = new Map<string, EventGame[]>();
  try {
    const at = now();
    const games = await prismaClient.eventGame.findMany({
      where: {
        status: "SCHEDULED",
        availabilityStatus: "CLOSED",
        scheduledAt: { gt: at, lte: new Date(at.getTime() + 600_000) },
        event: { state: { in: ["OPEN", "CLOSED"] } },
        audit: { some: { action: rosterLockAction } },
      },
      include: { event: { select: { guildId: true } } },
      orderBy: { scheduledAt: "asc" },
    });
    for (const game of games
      .filter(
        (g) =>
          reminderDue(g, now()) &&
          !running.has(g.event.guildId) &&
          g.teamIds.some(
            (id) => verifiedRosterTeam(g, id) && !reminderClaimed(g, id)
          )
      )
      .slice(0, 30)) {
      const id = game.event.guildId;
      groups.set(id, [...(groups.get(id) ?? []), game]);
    }
    for (const id of groups.keys()) running.add(id);
  } catch {
    logger.warn("[event-game] Attendance reminder scan failed");
  } finally {
    scanning.delete(client);
  }
  await Promise.all(
    [...groups].map(async ([guildId, games]) => {
      try {
        const guild = client.guilds.cache.get(guildId);
        if (!guild?.available) return;
        for (const game of games) {
          for (const teamId of game.teamIds) {
            if (
              reminderClaimed(game, teamId) ||
              !verifiedRosterTeam(game, teamId)
            )
              continue;
            try {
              await remindTeam(guild, game, teamId, now);
            } catch {
              logger.warn(
                `[event-game] Attendance reminder skipped or checkpoint unavailable game=${game.number}`
              );
            }
          }
        }
      } finally {
        running.delete(guildId);
      }
    })
  );
}

export function startEventGameReminders(client: Client) {
  if (started.has(client)) return;
  started.add(client);
  const reminderTick = () => void processEventGameReminders(client);
  const identityReconciliationTick = () =>
    void processEventGameIdentityReconciliation(client);
  reminderTick();
  identityReconciliationTick();
  const reminderTimer = setInterval(reminderTick, 60_000);
  const reconciliationTimer = setInterval(
    identityReconciliationTick,
    5 * 60_000
  );
  reminderTimer.unref();
  reconciliationTimer.unref();
}
