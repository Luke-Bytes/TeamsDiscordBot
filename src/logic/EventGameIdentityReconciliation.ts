import type { EventGame, EventGameDelivery, Prisma } from "@prisma/client";
import type { Client, Guild } from "discord.js";
import { prismaClient } from "../database/prismaClient";
import logger from "../util/Logger";
import { reactionUsers } from "./EventGameDiscord";
import {
  acceptsIdentityReactions,
  refreshEventGameIdentity,
} from "./EventGameIdentityReactions";
import type { RefreshOutcome } from "./EventIdentityRefresh";
import { rosterLocked, verifiedRosterTeam } from "./EventGameRosterState";

const batchLimit = 24;
const parallel = 4;
const maxTracked = 256;
const scanBudgetMs = 40_000;
const scanIntervalMs = 5 * 60_000;
const idleIntervalMs = 15 * 60_000;

export type IdentityBatchSummary = {
  candidates: number;
  attempted: number;
  verified: number;
  unavailable: number;
  missing: number;
  conflict: number;
  ineligible: number;
  deferred: number;
  cursor: string | undefined;
};

/** Stable-ID round robin; advance by actual attempts, not by a fixed page.
 * Time-derived seed avoids restarting at the first player after downtime. */
export async function reconcileIdentityBatch(
  ids: readonly string[],
  cursor: string | undefined,
  seed: number,
  refresh: (id: string) => Promise<RefreshOutcome>,
  now = Date.now
): Promise<IdentityBatchSummary> {
  const sorted = [...new Set(ids)].sort();
  const next =
    cursor === undefined
      ? sorted.length
        ? seed % sorted.length
        : 0
      : sorted.findIndex((id) => id > cursor);
  const start = Math.max(0, next);
  const summary: IdentityBatchSummary = {
    candidates: sorted.length,
    attempted: 0,
    verified: 0,
    unavailable: 0,
    missing: 0,
    conflict: 0,
    ineligible: 0,
    deferred: sorted.length,
    cursor,
  };
  const deadline = now() + scanBudgetMs;
  const limit = Math.min(sorted.length, batchLimit);
  for (let i = 0; i < limit && now() < deadline; i += parallel) {
    const wave = Array.from(
      { length: Math.min(parallel, limit - i) },
      (_, j) => sorted[(start + i + j) % sorted.length]
    );
    const outcomes = await Promise.all(
      wave.map((id) => refresh(id).catch((): RefreshOutcome => "unavailable"))
    );
    for (const outcome of outcomes) {
      summary.attempted++;
      if (outcome !== "busy") {
        summary[outcome]++;
        summary.deferred--;
      }
    }
    summary.cursor = wave[wave.length - 1];
  }
  return summary;
}

const scanning = new WeakSet<Client>();
const cursors = new WeakMap<Client, Map<string, string>>();
const gameCursors = new WeakMap<Client, string>();
const deliveryCursors = new WeakMap<Client, Map<string, string>>();
const nextScanAt = new WeakMap<Client, number>();
const latest = new Map<
  string,
  { revision: number; summary: IdentityBatchSummary }
>();

function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  if (map.size >= maxTracked) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

async function candidates(
  guild: Guild,
  game: EventGame,
  delivery: EventGameDelivery
) {
  const users = await reactionUsers(guild, game, delivery);
  if (users === null) return null;
  const memberships = await prismaClient.eventTeamMembership.findMany({
    where: {
      eventId: game.eventId,
      teamId: delivery.teamId,
      kind: { not: "NON_PLAYING_CAPTAIN" },
    },
    select: { signupId: true },
  });
  const roster = await prismaClient.eventSignup.findMany({
    where: {
      eventId: game.eventId,
      status: "CONFIRMED",
      id: { in: memberships.map((m) => m.signupId) },
    },
    select: { discordUserId: true },
  });
  return roster
    .filter((p) => users.has(p.discordUserId))
    .map((p) => p.discordUserId);
}

/** Periodic recovery sweep, separate from event-driven reaction handling and
 * availability closing. At most one game/delivery and 24 identity attempts
 * per scan. Time-derived slots rotate targets across process restarts. */
export async function processEventGameIdentityReconciliation(
  client: Client,
  now = () => new Date()
) {
  if (scanning.has(client) || !client.isReady()) return;
  const startedAt = now().getTime();
  if ((nextScanAt.get(client) ?? 0) > startedAt) return;
  // Avoid repeated database scans after errors and keep a quiet instance
  // quiet when no scheduled event games exist.
  nextScanAt.set(client, startedAt + scanIntervalMs);
  scanning.add(client);
  try {
    const where: Prisma.EventGameWhereInput = {
      status: "SCHEDULED",
      availabilityStatus: { in: ["OPEN", "CLOSED"] },
      event: { is: { state: { in: ["OPEN", "CLOSED"] } } },
    };
    const count = await prismaClient.eventGame.count({ where });
    if (!count) {
      nextScanAt.set(client, startedAt + idleIntervalMs);
      return;
    }
    const slot = Math.floor(now().getTime() / 60_000);
    const cursor = gameCursors.get(client);
    const read = (filter: Prisma.EventGameWhereInput, skip = 0) =>
      prismaClient.eventGame.findMany({
        where: filter,
        orderBy: { id: "asc" },
        skip,
        take: Math.min(batchLimit, count),
        include: { event: { select: { guildId: true } } },
      });
    const next = await read(
      cursor ? { AND: [where, { id: { gt: cursor } }] } : where,
      cursor ? 0 : slot % count
    );
    const firstPage = next.length ? next : await read(where);
    const gameIndex = firstPage.findIndex(
      (candidate) =>
        (candidate.availabilityStatus === "OPEN" ||
          candidate.audit.some((entry) => entry.action === "LOCK_ROSTER")) &&
        candidate.deliveries.some(
          (delivery) =>
            delivery.status === "READY" && Boolean(delivery.messageId)
        ) &&
        !candidate.deliveries.some((delivery) => delivery.status === "SENDING")
    );
    const game = gameIndex < 0 ? undefined : firstPage[gameIndex];
    if (!game) {
      if (firstPage.length)
        gameCursors.set(client, firstPage[firstPage.length - 1].id);
      return;
    }
    gameCursors.set(client, game.id);
    if (!acceptsIdentityReactions(game)) return;
    const guild = client.guilds.cache.get(game.event.guildId);
    if (!guild?.available) return;
    const deliveries = game.deliveries
      .filter(
        (d) =>
          d.status === "READY" &&
          d.messageId &&
          (!rosterLocked(game) || verifiedRosterTeam(game, d.teamId))
      )
      .sort((a, b) => a.teamId.localeCompare(b.teamId));
    if (!deliveries.length) return;
    const gameSlot = Math.floor(slot / count);
    const teamCursors =
      deliveryCursors.get(client) ?? new Map<string, string>();
    deliveryCursors.set(client, teamCursors);
    const teamCursor = teamCursors.get(game.id);
    const delivery =
      teamCursor === undefined
        ? deliveries[gameSlot % deliveries.length]
        : (deliveries.find((d) => d.teamId > teamCursor) ?? deliveries[0]);
    remember(teamCursors, game.id, delivery.teamId);
    const ids = await candidates(guild, game, delivery);
    if (ids === null) {
      latest.delete(game.id);
      logger.warn(
        "[event-game] Identity reconciliation deferred: announcement evidence unavailable."
      );
      return;
    }
    const tracked = cursors.get(client) ?? new Map<string, string>();
    cursors.set(client, tracked);
    const key = JSON.stringify([game.id, delivery.teamId, delivery.messageId]);
    const summary = await reconcileIdentityBatch(
      ids,
      tracked.get(key),
      Math.floor(gameSlot / deliveries.length),
      (id) => refreshEventGameIdentity(game, delivery, guild, id)
    );
    if (summary.cursor !== undefined) remember(tracked, key, summary.cursor);
    remember(latest, game.id, { revision: game.revision, summary });
  } catch {
    logger.warn("[event-game] Identity reconciliation scan unavailable.");
  } finally {
    scanning.delete(client);
  }
}

/** This is a single last-batch observation, never a completion claim. */
export function eventIdentityReconciliationNote(game: EventGame) {
  if (game.status !== "SCHEDULED") return "";
  const last = latest.get(game.id);
  const base =
    "Minecraft names use saved linked accounts; identity checks continue while the game is scheduled.";
  if (!last || last.revision !== game.revision) return base;
  const s = last.summary;
  return (
    base +
    "\nLatest team scan: " +
    `${s.verified} verified, ${s.deferred} deferred, ${s.unavailable} unavailable, ${s.missing + s.conflict} needing account review, ${s.ineligible} no longer eligible. This is not a whole-game verification.`
  );
}
