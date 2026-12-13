import type { EventGame, EventGamePlayerSnapshot } from "@prisma/client";
import type { Guild } from "discord.js";
import { prismaClient } from "../database/prismaClient";
import { eligibility } from "./EventGameAvailability";
import { reactionUsers } from "./EventGameDiscord";
import { parseCheckpoint } from "./EventTeamDiscordResources";
import type { EventTransaction } from "./EventTransaction";
import { EventRequestError } from "./EventRequestError";
import {
  assertGameRevision,
  audit,
  eventGameService,
} from "./EventGameService";
import {
  effectiveRoster,
  rosterAvailability,
  rosterLocked,
  rosterSwapAction,
  sameRosterIdentity,
  verifiedRosterTeam,
} from "./EventGameRosterState";

export async function resolveRosterGame(
  guildId: string,
  eventId: string,
  number: number | null
) {
  if (number !== null) return eventGameService.get(guildId, eventId, number);
  const games = await eventGameService.list(guildId, eventId, {
    status: "SCHEDULED",
  });
  if (!games.length)
    throw new EventRequestError(
      "No scheduled event game found. Announce a game first."
    );
  return games[0];
}

export async function currentRosterEligibility(
  db: Pick<
    EventTransaction,
    "eventSignup" | "eventTeamMembership" | "eventTeam"
  >,
  game: EventGame
) {
  const [rows, teams] = await Promise.all([
    eligibility(db, game),
    db.eventTeam.findMany({ where: { eventId: game.eventId } }),
  ]);
  return rows.map((row) => {
    const team = teams.find((t) => t.id === row.teamId && !t.deletedAt);
    const delivery = game.deliveries.find((d) => d.teamId === row.teamId);
    const canRead =
      !!team &&
      !!delivery &&
      team.discordTextChannelId === delivery.channelId &&
      team.discordRoleId === delivery.roleId &&
      !parseCheckpoint(team.resourceOperation).pending;
    return { ...row, eligible: team ? row.eligible : [], canRead, team };
  });
}

export async function liveRoster(
  guild: Guild,
  game: EventGame,
  teamIds?: string[],
  db = prismaClient
) {
  const rows = await currentRosterEligibility(db, game);
  const selected = rows.filter(
    (row) => !teamIds || teamIds.includes(row.teamId)
  );
  return Promise.all(
    selected.map(async (row) => {
      const delivery = game.deliveries.find((d) => d.teamId === row.teamId);
      const users =
        delivery && row.canRead
          ? await reactionUsers(guild, game, delivery)
          : null;
      return rosterAvailability(game, row.teamId, row.eligible, users);
    })
  );
}

export function resolveRosterPlayer(
  players: EventGamePlayerSnapshot[],
  input: string
) {
  const token = input.trim();
  const id = /^<@!?(\d{17,20})>$/.exec(token)?.[1] ?? token;
  const exact = players.filter(
    (p) => p.discordUserId === id || p.signupId === id
  );
  const matches = exact.length
    ? exact
    : players.filter(
        (p) => p.minecraftUsername.toLowerCase() === token.toLowerCase()
      );
  if (matches.length !== 1)
    throw new EventRequestError(
      "Unknown or ambiguous player; use Discord ID or signup ID."
    );
  return matches[0];
}

function assertSwappable(game: EventGame) {
  if (!rosterLocked(game) || game.status !== "SCHEDULED")
    throw new EventRequestError(
      "Lock a scheduled game before swapping players."
    );
}

export async function swapRosterPlayer(
  guild: Guild,
  game: EventGame,
  actor: string,
  out: string,
  incoming: string
) {
  assertSwappable(game);
  const outgoing = resolveRosterPlayer(effectiveRoster(game), out);
  const row = (await liveRoster(guild, game, [outgoing.teamId]))[0];
  if (!row?.verified)
    throw new EventRequestError(
      "Substitute availability could not be verified."
    );
  if (!verifiedRosterTeam(game, outgoing.teamId))
    throw new EventRequestError("This team's original roster is unverified.");
  const replacement = resolveRosterPlayer(row.eligible, incoming);
  if (!row.substitutes.some((p) => sameRosterIdentity(p, replacement)))
    throw new EventRequestError(
      "Incoming player is not an available substitute from the same team."
    );
  return eventGameService.mutate(
    guild.id,
    game.eventId,
    game.number,
    async (tx, current) => {
      assertGameRevision(current, game.revision);
      assertSwappable(current);
      const currentEligible = (
        await currentRosterEligibility(tx, current)
      ).find((r) => r.teamId === outgoing.teamId);
      const roster = effectiveRoster(current);
      if (
        !roster.some((p) => sameRosterIdentity(p, outgoing)) ||
        !currentEligible?.canRead ||
        !currentEligible.eligible.some((p) =>
          sameRosterIdentity(p, replacement)
        ) ||
        roster.some(
          (p) =>
            p.signupId === replacement.signupId ||
            p.discordUserId === replacement.discordUserId ||
            p.minecraftUUID.toLowerCase() ===
              replacement.minecraftUUID.toLowerCase()
        )
      )
        throw new EventRequestError(
          "Roster or substitute eligibility changed. Retry the swap."
        );
      return tx.eventGame.update({
        where: { id: current.id },
        data: {
          revision: { increment: 1 },
          audit: {
            push: audit(rosterSwapAction, actor, null, outgoing, replacement),
          },
        },
      });
    }
  );
}
