import type { EventGame, EventGamePlayerSnapshot } from "@prisma/client";
import type { Guild } from "discord.js";
import { prismaClient } from "../database/prismaClient";
import { eligibility } from "./EventGameAvailability";
import { reactionUsers } from "./EventGameDiscord";
import { parseCheckpoint } from "./EventTeamDiscordResources";
import { gameRooms } from "./EventGameRoomState";
import { resolveGameSide } from "./EventGameRules";
import type { EventTransaction } from "./EventTransaction";
import { EventRequestError } from "./EventRequestError";
import {
  assertGameRevision,
  audit,
  eventGameService,
} from "./EventGameService";
import {
  effectiveRoster,
  currentRosterNames,
  overlaps,
  rosterAddAction,
  rosterAssignAction,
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
    "eventSignup" | "eventTeamMembership" | "eventTeam" | "player"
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

/** Explicit organiser additions are independent of the frozen reaction evidence. */
export async function addRosterPlayers(
  guild: Guild,
  game: EventGame,
  actor: string,
  inputs: string[]
) {
  if (!rosterLocked(game) || game.status !== "SCHEDULED")
    throw new EventRequestError("Lock a scheduled game before adding players.");
  if (!inputs.length)
    throw new EventRequestError("Select at least one player.");
  return eventGameService.mutateRoster(
    guild.id,
    game.eventId,
    game.number,
    async (tx, current) => {
      assertGameRevision(current, game.revision);
      if (!rosterLocked(current) || current.status !== "SCHEDULED")
        throw new EventRequestError(
          "This game no longer has an editable roster."
        );
      const eligible = (await currentRosterEligibility(tx, current))
        .filter((row) => verifiedRosterTeam(current, row.teamId))
        .flatMap((row) => row.eligible);
      const roster = effectiveRoster(current);
      const additions: EventGamePlayerSnapshot[] = [];
      for (const input of inputs) {
        const player = resolveRosterPlayer(eligible, input);
        if ([...roster, ...additions].some((p) => overlaps(p, player)))
          throw new EventRequestError(
            "A selected player is already on the roster or was selected twice."
          );
        additions.push(player);
      }
      return tx.eventGame.update({
        where: { id: current.id },
        data: {
          revision: { increment: 1 },
          audit: { push: audit(rosterAddAction, actor, null, null, additions) },
        },
      });
    }
  );
}

/** Guest picks do not alter the player's permanent event team. */
export async function assignRosterSide(
  guild: Guild,
  game: EventGame,
  actor: string,
  input: string,
  destination: string
) {
  return eventGameService.mutateRoster(
    guild.id,
    game.eventId,
    game.number,
    async (tx, current) => {
      assertGameRevision(current, game.revision);
      if (
        !rosterLocked(current) ||
        current.status !== "SCHEDULED" ||
        current.sides.length < 2
      )
        throw new EventRequestError(
          "Lock the roster and select playing sides before picking guests."
        );
      if (gameRooms(current).length)
        throw new EventRequestError(
          "Clear the temporary rooms before changing guest picks."
        );
      const frozen = effectiveRoster(current);
      const rows = await currentRosterEligibility(tx, current);
      const selection = resolveRosterPlayer(
        currentRosterNames(
          frozen,
          rows.flatMap((r) => r.eligible)
        ),
        input
      );
      const player = frozen.find((p) => sameRosterIdentity(p, selection))!;
      if (
        current.sides.some((s) =>
          s.teams.some((t) => t.teamId === player.teamId)
        )
      )
        throw new EventRequestError(
          "This player is already on a playing team's side."
        );
      const sideId =
        destination.toLowerCase() === "pool"
          ? ""
          : resolveGameSide(destination, current.sides);
      if (player.sideId === sideId) return current;
      if (
        sideId &&
        !rows.some((row) =>
          row.eligible.some((p) => sameRosterIdentity(p, player))
        )
      )
        throw new EventRequestError(
          "This player is no longer eligible for this event game."
        );
      return tx.eventGame.update({
        where: { id: current.id },
        data: {
          revision: { increment: 1 },
          audit: {
            push: audit(rosterAssignAction, actor, null, player.sideId, {
              player,
              sideId,
            }),
          },
        },
      });
    }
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
  const frozen = effectiveRoster(game);
  const rows = await currentRosterEligibility(prismaClient, game);
  const selection = resolveRosterPlayer(
    currentRosterNames(
      frozen,
      rows.flatMap((r) => r.eligible)
    ),
    out
  );
  const outgoing = frozen.find((p) => sameRosterIdentity(p, selection))!;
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
  return eventGameService.mutateRoster(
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
        outgoing.sideId &&
        !current.teamIds.includes(outgoing.teamId) &&
        gameRooms(current).length
      )
        throw new EventRequestError(
          "Clear temporary rooms before swapping an individually picked guest."
        );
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
      const verifiedReplacement = currentEligible.eligible.find((p) =>
        sameRosterIdentity(p, replacement)
      )!;
      return tx.eventGame.update({
        where: { id: current.id },
        data: {
          revision: { increment: 1 },
          audit: {
            push: audit(
              rosterSwapAction,
              actor,
              null,
              outgoing,
              verifiedReplacement
            ),
          },
        },
      });
    }
  );
}
