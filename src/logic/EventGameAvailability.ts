import { randomUUID } from "crypto";
import type { EventGame, EventGameAvailability } from "@prisma/client";
import type { Guild } from "discord.js";
import { prismaClient } from "../database/prismaClient";
import {
  eventGameService,
  audit,
  assertGameRevision,
} from "./EventGameService";
import { eligiblePlayers } from "./EventGameRules";
import { reactionUsers } from "./EventGameDiscord";
import type { EventTransaction } from "./EventTransaction";
import { EventRequestError } from "./EventRequestError";
import { refreshEventGameIdentity } from "./EventGameIdentityReactions";
import {
  rosterLocked,
  rosterLockAction,
  verifiedRosterTeam,
} from "./EventGameRosterState";

export async function eligibility(
  db: Pick<EventTransaction, "eventSignup" | "eventTeamMembership">,
  g: EventGame
): Promise<EventGameAvailability[]> {
  const invitedIds = g.deliveries.map((d) => d.teamId);
  const [roster, memberships] = await Promise.all([
    db.eventSignup.findMany({ where: { eventId: g.eventId } }),
    db.eventTeamMembership.findMany({
      where: { eventId: g.eventId, teamId: { in: invitedIds } },
    }),
  ]);
  const players = eligiblePlayers(g.sides, roster, memberships, invitedIds);
  return invitedIds.map((teamId) => ({
    teamId,
    verified: false,
    eligible: players.filter((p) => p.teamId === teamId),
    available: [],
  }));
}
async function collect(
  guild: Guild,
  g: EventGame,
  rows: EventGameAvailability[]
) {
  const result: EventGameAvailability[] = [];
  for (const row of rows) {
    if (row.verified) {
      result.push(row);
      continue;
    }
    const delivery = g.deliveries.find((d) => d.teamId === row.teamId);
    const users = delivery ? await reactionUsers(guild, g, delivery) : null;
    result.push({
      ...row,
      verified: users !== null,
      available:
        users === null
          ? []
          : row.eligible.filter((p) => users.has(p.discordUserId)),
    });
  }
  return result;
}
export async function liveAvailability(guild: Guild, g: EventGame) {
  if (g.availabilityStatus !== "OPEN") return g.availability;
  return collect(guild, g, await eligibility(prismaClient, g));
}
/** Reconcile a bounded batch of missed reactions before creating the closing
 * checkpoint. Read-only displays and CLOSING recovery never invoke Mojang. */
async function reconcileBeforeLock(guild: Guild, game: EventGame) {
  const rows = await collect(
    guild,
    game,
    await eligibility(prismaClient, game)
  );
  const candidates = rows.flatMap((row) => {
    const delivery = game.deliveries.find((d) => d.teamId === row.teamId);
    return row.verified && delivery
      ? row.available.map((player) => ({ player, delivery }))
      : [];
  });
  const unique = [
    ...new Map(
      candidates.map((entry) => [entry.player.discordUserId, entry])
    ).values(),
  ].slice(0, 12);
  // Provider concurrency is also capped in the shared refresh implementation.
  for (let i = 0; i < unique.length; i += 4) {
    await Promise.allSettled(
      unique
        .slice(i, i + 4)
        .map(({ player, delivery }) =>
          refreshEventGameIdentity(
            game,
            delivery,
            guild.id,
            player.discordUserId
          )
        )
    );
  }
}

export async function closeAvailability(
  guild: Guild,
  g: EventGame,
  actor: string,
  acceptUnknown: boolean,
  activateRoster = false,
  expectedRevision?: number
) {
  if (
    activateRoster &&
    g.status === "SCHEDULED" &&
    g.availabilityStatus === "OPEN"
  )
    await reconcileBeforeLock(guild, g).catch(() => undefined);
  const token = randomUUID();
  const closing = await eventGameService.mutateRoster(
    guild.id,
    g.eventId,
    g.number,
    async (tx, current) => {
      if (expectedRevision !== undefined)
        assertGameRevision(current, expectedRevision);
      if (activateRoster && current.status !== "SCHEDULED")
        throw new EventRequestError("Only scheduled games can lock rosters.");
      if (current.availabilityStatus === "CLOSED") {
        if (!activateRoster || rosterLocked(current)) return current;
        if (
          !current.deliveries.every((d) =>
            verifiedRosterTeam(current, d.teamId)
          ) &&
          !acceptUnknown
        )
          throw new EventRequestError(
            "Saved availability is incomplete; explicitly accept unknown results."
          );
        return tx.eventGame.update({
          where: { id: current.id },
          data: {
            audit: {
              push: audit(
                rosterLockAction,
                actor,
                acceptUnknown ? "Accepted unknown saved registrations" : null
              ),
            },
            revision: { increment: 1 },
          },
        });
      }
      if (current.availabilityStatus === "CANCELLED")
        throw new EventRequestError("Availability was cancelled.");
      if (current.deliveries.some((d) => d.status === "SENDING"))
        throw new EventRequestError(
          "Recover uncertain delivery before closing availability."
        );
      if (
        current.availabilityStatus === "OPEN" &&
        !acceptUnknown &&
        current.deliveries.some(
          (d) => d.status === "PENDING" || d.status === "SENT"
        )
      )
        throw new EventRequestError(
          "Finish publishing and seeding reactions first, or close with accept_unknown:true."
        );
      const rows =
        current.availabilityStatus === "CLOSING"
          ? current.availability
          : await eligibility(tx, current);
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          availabilityStatus: "CLOSING",
          availability: rows,
          availabilityToken: token,
          revision: { increment: 1 },
        },
      });
    }
  );
  if (closing.availabilityStatus === "CLOSED") return closing;
  const rows = await collect(guild, closing, closing.availability);
  return eventGameService.mutateRoster(
    guild.id,
    g.eventId,
    g.number,
    async (tx, current) => {
      if (
        current.availabilityStatus !== "CLOSING" ||
        current.availabilityToken !== token
      )
        throw new EventRequestError(
          "Availability finalisation changed; view the game again."
        );
      if (activateRoster && current.status !== "SCHEDULED")
        throw new EventRequestError("Game is no longer scheduled.");
      const complete = rows.every((r) => r.verified) || acceptUnknown;
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          availability: rows,
          availabilityStatus: complete ? "CLOSED" : "CLOSING",
          ...(complete
            ? {
                availabilityClosedAt: new Date(),
                availabilityClosedBy: actor,
                availabilityToken: null,
                audit: {
                  push: [
                    audit(
                      "CLOSE_AVAILABILITY",
                      actor,
                      acceptUnknown ? "Accepted unknown reactions" : null
                    ),
                    ...(activateRoster ? [audit(rosterLockAction, actor)] : []),
                  ],
                },
              }
            : {}),
          revision: { increment: 1 },
        },
      });
    }
  );
}
export async function cancelAvailability(
  guildId: string,
  g: EventGame,
  actor: string,
  reason: string,
  expectedRevision?: number
) {
  if (!reason.trim())
    throw new EventRequestError("Supply a cancellation reason.");
  return eventGameService.mutateRoster(
    guildId,
    g.eventId,
    g.number,
    async (tx, current) => {
      if (expectedRevision !== undefined)
        assertGameRevision(current, expectedRevision);
      if (current.availabilityStatus === "CANCELLED") return current;
      if (current.availabilityStatus === "CLOSED")
        throw new EventRequestError(
          "Closed availability snapshots are preserved."
        );
      if (current.deliveries.some((d) => d.status === "SENDING"))
        throw new EventRequestError("Resolve uncertain delivery first.");
      if (
        !["CANCELLED", "ABANDONED"].includes(current.status) &&
        current.result?.outcome !== "VOID"
      )
        throw new EventRequestError(
          "Cancel availability only for cancelled, abandoned or voided games."
        );
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          availabilityStatus: "CANCELLED",
          availabilityToken: null,
          availabilityClosedAt: new Date(),
          availabilityClosedBy: actor,
          revision: { increment: 1 },
          audit: { push: audit("CANCEL_AVAILABILITY", actor, reason) },
        },
      });
    }
  );
}
