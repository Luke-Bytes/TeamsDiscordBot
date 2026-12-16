import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { Client } from "discord.js";
import { ConfigManager } from "../ConfigManager";
import { prismaClient } from "../database/prismaClient";
import { eventService } from "./EventService";
import {
  queueReturningEventTeamMember,
  syncEventTeams,
  EventTeamSyncResult,
} from "./EventTeamDiscordSync";
import { recoverEventDraftDisplay } from "../commands/EventDraftPresentation";

const running = new Set<string>();
const started = new WeakSet<Client>();
const teamSyncWarnings = new Map<string, string>();

// Legacy pending records may have either a missing or explicit-null token.
// Every new request replaces the token, independently of timestamp precision.
function pendingVersion(
  token: string | null,
  updatedAt: Date
): Prisma.EventSignupWhereInput {
  if (token != null) return { roleSyncToken: token };
  return {
    updatedAt,
    OR: [{ roleSyncToken: null }, { roleSyncToken: { isSet: false } }],
  };
}

function discordCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

function failureCodeSummary(failures: EventTeamSyncResult["failures"]): string {
  const counts = new Map<string, number>();
  for (const item of failures) {
    const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(item.code)
      ? item.code
      : "UNKNOWN";
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return (
    [...counts]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([code, count]) => `${code}:${count}`)
      .join(",") || "none"
  );
}

function failureResourceSummary(
  failures: EventTeamSyncResult["failures"]
): string {
  const counts = new Map<string, number>();
  for (const item of failures) {
    const resource = item.resource ?? "general";
    counts.set(resource, (counts.get(resource) ?? 0) + 1);
  }
  return (
    [...counts]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([resource, count]) => `${resource}:${count}`)
      .join(",") || "none"
  );
}

function warnTeamSyncPending(guildId: string, diagnostic: string) {
  if (teamSyncWarnings.get(guildId) === diagnostic) return;
  teamSyncWarnings.delete(guildId);
  if (teamSyncWarnings.size >= 256) {
    const oldest = teamSyncWarnings.keys().next().value;
    if (oldest !== undefined) teamSyncWarnings.delete(oldest);
  }
  teamSyncWarnings.set(guildId, diagnostic);
  console.warn(
    `[events] Team reconciliation pending guild=${guildId} ${diagnostic}`
  );
}

/** Retry Discord side effects independently of the committed application. */
export async function syncEventDiscord(client: Client, guildId?: string) {
  const roleId = ConfigManager.getConfig().roles.eventParticipantRole;
  const guildIds = guildId ? [guildId] : [...client.guilds.cache.keys()];
  const teamResults = new Map<string, EventTeamSyncResult>();
  for (const id of guildIds) {
    if (running.has(id)) continue;
    running.add(id);
    try {
      // The finally block still reconciles team resources if no general
      // event participant role is configured.
      if (!roleId) continue;
      await eventService.reconcile(id);
      const pending = await prismaClient.eventSignup.findMany({
        where: { event: { guildId: id }, roleSyncPending: true },
        select: {
          id: true,
          discordUserId: true,
          updatedAt: true,
          roleSyncToken: true,
          event: { select: { state: true } },
        },
      });
      const byMember = new Map<string, typeof pending>();
      for (const signup of pending) {
        const rows = byMember.get(signup.discordUserId);
        if (rows) rows.push(signup);
        else byMember.set(signup.discordUserId, [signup]);
      }

      if (byMember.size) {
        const guild = await client.guilds.fetch(id);
        for (const [userId, rows] of byMember) {
          try {
            // Resolve positive authority, not the complement of the roster.
            // A historical finish is a separate, explicit cleanup basis.
            const readAuthority = async () => {
              const state = await prismaClient.eventGuildState.findUnique({
                where: { guildId: id },
                select: { currentEventId: true },
              });
              const eventId = state?.currentEventId;
              if (!eventId) throw new Error("Current event unavailable.");
              const signup = await prismaClient.eventSignup.findUnique({
                where: {
                  eventId_discordUserId: { eventId, discordUserId: userId },
                },
                select: {
                  status: true,
                  event: { select: { guildId: true, state: true } },
                },
              });
              if (signup) {
                if (
                  signup.event.guildId !== id ||
                  !["OPEN", "CLOSED", "FINISHED"].includes(
                    signup.event.state
                  ) ||
                  !["CONFIRMED", "RESERVE", "WITHDRAWN"].includes(signup.status)
                )
                  throw new Error("Invalid participant role authority.");
                return {
                  eventId,
                  desired:
                    signup.status === "CONFIRMED" &&
                    signup.event.state !== "FINISHED",
                  basis: signup.event.state + ":" + signup.status,
                };
              }
              // A replacement event can have no signup for a former member.
              // Require a real current event and an exact queued terminal row;
              // an empty or inconsistent roster alone cannot authorize removal.
              if (rows.some((row) => row.event.state !== "FINISHED"))
                throw new Error("Current signup unavailable.");
              const current = await prismaClient.standaloneEvent.findFirst({
                where: {
                  id: eventId,
                  guildId: id,
                  state: { in: ["OPEN", "CLOSED", "FINISHED"] },
                },
                select: { id: true },
              });
              const finished = await prismaClient.eventSignup.findFirst({
                where: {
                  discordUserId: userId,
                  event: { guildId: id, state: "FINISHED" },
                  roleSyncPending: true,
                  OR: rows.map(({ id, updatedAt, roleSyncToken }) => ({
                    id,
                    ...pendingVersion(roleSyncToken, updatedAt),
                  })),
                },
                orderBy: { id: "asc" },
                select: { id: true },
              });
              if (!current || !finished)
                throw new Error("Historical cleanup authority unavailable.");
              return {
                eventId,
                desired: false,
                basis: "finished:" + finished.id,
              };
            };
            const authority = await readAuthority();
            const member = await guild.members
              .fetch({ user: userId, force: true })
              .catch((error: unknown) => {
                if (discordCode(error) === 10007) return null;
                throw error;
              });
            if (member) {
              // Do not infer success from a potentially stale role cache.
              if (authority.desired) await member.roles.add(roleId);
              else {
                const latest = await readAuthority();
                if (
                  latest.desired ||
                  latest.eventId !== authority.eventId ||
                  latest.basis !== authority.basis
                )
                  throw new Error("Participant role authority changed.");
                await member.roles.remove(roleId);
              }
            }
            // Unknown Member is safe to acknowledge: joining again queues
            // restoration. A concurrent change queues a newer version which
            // must not be cleared, even when another historical row matches.
            await prismaClient.eventSignup.updateMany({
              where: {
                roleSyncPending: true,
                OR: rows.map(({ id, updatedAt, roleSyncToken }) => ({
                  id,
                  ...pendingVersion(roleSyncToken, updatedAt),
                })),
              },
              data: { roleSyncPending: false },
            });
          } catch {
            console.warn(
              `[events] Role sync pending guild=${id} member=${userId}`
            );
          }
        }
      }
    } catch {
      console.warn(`[events] Reconciliation pending guild=${id}`);
    } finally {
      try {
        const teams = await syncEventTeams(client, id);
        teamResults.set(id, teams);
        if (teams.complete) {
          teamSyncWarnings.delete(id);
        } else {
          warnTeamSyncPending(
            id,
            `failures=${teams.failures.length} codes=${failureCodeSummary(teams.failures)} resources=${failureResourceSummary(teams.failures)} uncertain=${teams.uncertainOperations.length}`
          );
        }
      } catch {
        warnTeamSyncPending(id, "scan=failed");
      } finally {
        try {
          await recoverEventDraftDisplay(client, id);
        } finally {
          running.delete(id);
        }
      }
    }
  }
  return teamResults;
}

export async function syncReturningEventMember(
  client: Client,
  guildId: string,
  userId: string
) {
  try {
    if (ConfigManager.getConfig().roles.eventParticipantRole) {
      await prismaClient.eventSignup.updateMany({
        where: { discordUserId: userId, event: { guildId } },
        data: { roleSyncPending: true, roleSyncToken: randomUUID() },
      });
    }
  } finally {
    try {
      await queueReturningEventTeamMember(guildId, userId);
    } finally {
      await syncEventDiscord(client, guildId);
    }
  }
}

export function startEventDiscordSync(client: Client) {
  if (started.has(client)) return;
  started.add(client);
  // Only the per-guild guard should block overlap. A slow guild must
  // not prevent a later tick from processing other guilds.
  void syncEventDiscord(client);
  const timer = setInterval(() => void syncEventDiscord(client), 60_000);
  timer.unref();
}
