import type { EventGame, EventGamePlayerSnapshot } from "@prisma/client";
import type { AutocompleteInteraction, Guild } from "discord.js";
import { eventService } from "../logic/EventService";
import { eventGameService } from "../logic/EventGameService";
import {
  currentRosterEligibility,
  liveRoster,
  resolveRosterGame,
  resolveRosterPlayer,
} from "../logic/EventGameRoster";
import {
  effectiveRoster,
  rosterLocked,
  sameRosterIdentity,
} from "../logic/EventGameRosterState";
import { invitedGameTeams } from "../logic/EventGameRules";
import { EventRequestError } from "../logic/EventRequestError";
import { prismaClient } from "../database/prismaClient";
import { withTimeout } from "../util/Utils";

/** Bind suggested players to the exact match, so a new announcement cannot
 * silently redirect a swap between selecting a name and submitting it. */
export function swapPlayerInput(game: EventGame, value: string) {
  if (!value.startsWith("swap:")) return value;
  const [, gameId, signupId, ...extra] = value.split(":");
  if (gameId !== game.id || !signupId || extra.length)
    throw new EventRequestError(
      "The selected player belongs to a different game. Select the game and players again."
    );
  return signupId;
}

export function rosterPlayerChoices(
  game: EventGame,
  players: EventGamePlayerSnapshot[],
  query: string
) {
  const teams = new Map(invitedGameTeams(game).map((t) => [t.teamId, t.name]));
  const search = query.trim().toLowerCase();
  return players
    .map((player) => {
      const team = teams.get(player.teamId) ?? "Event team";
      return {
        name: (
          player.minecraftUsername +
          " — " +
          team +
          " · Game #" +
          game.number
        ).slice(0, 100),
        value: "swap:" + game.id + ":" + player.signupId,
        search: (
          player.minecraftUsername +
          " " +
          team +
          " " +
          player.discordUserId +
          " " +
          player.signupId
        ).toLowerCase(),
      };
    })
    .filter(
      (choice) => choice.value.length <= 100 && choice.search.includes(search)
    )
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 25)
    .map(({ name, value }) => ({ name, value }));
}

export async function swapPlayerChoices(
  guild: Guild,
  game: EventGame,
  field: "out" | "in",
  query: string,
  outgoing: string | null,
  reads = {
    eligibility: (g: EventGame) => currentRosterEligibility(prismaClient, g),
    live: liveRoster,
  }
) {
  if (game.status !== "SCHEDULED" || !rosterLocked(game)) return [];
  const roster = effectiveRoster(game);
  if (field === "out") {
    const rows = await reads.eligibility(game);
    const eligible = rows.flatMap((row) => row.eligible);
    return rosterPlayerChoices(
      game,
      roster.map((player) => {
        const current = eligible.find((p) => sameRosterIdentity(player, p));
        return current
          ? { ...player, minecraftUsername: current.minecraftUsername }
          : player;
      }),
      query
    );
  }
  if (!outgoing) return [];
  // Suggestions are advisory: use the same frozen identity and live reaction
  // checks as execution, and never advertise a substitute on unknown evidence.
  const out = resolveRosterPlayer(roster, swapPlayerInput(game, outgoing));
  const row = (await reads.live(guild, game, [out.teamId]))[0];
  if (!row?.verified || row.teamId !== out.teamId) return [];
  return rosterPlayerChoices(game, row.substitutes, query);
}

export function gameNumberChoices(games: EventGame[], query: string) {
  const search = query.trim().toLowerCase();
  return games
    .filter((g) =>
      (String(g.number) + " " + g.title + " " + g.map)
        .toLowerCase()
        .includes(search)
    )
    .slice(0, 25)
    .map((g) => ({
      name: (
        "Game #" +
        g.number +
        " — " +
        (g.title || g.map) +
        (g.status === "IN_PROGRESS"
          ? " (In progress)"
          : rosterLocked(g)
            ? " (Locked)"
            : " (Scheduled)")
      ).slice(0, 100),
      value: g.number,
    }));
}

export async function eventGameRosterAutocomplete(
  i: AutocompleteInteraction,
  field: string,
  query: string
) {
  let choices: { name: string; value: string | number }[] = [];
  try {
    if (i.guildId && i.guild) {
      const guildId = i.guildId;
      const guild = i.guild;
      choices = await withTimeout(
        (async () => {
          const event = await eventService.get(
            guildId,
            i.options.getString("event") || undefined
          );
          if (field === "game") {
            const games = await eventGameService.list(guildId, event.id, {
              status:
                i.options.getSubcommand() === "registered"
                  ? { in: ["SCHEDULED", "IN_PROGRESS"] }
                  : "SCHEDULED",
            });
            return gameNumberChoices(games, query);
          }
          if (field !== "out" && field !== "in") return [];
          const game = await resolveRosterGame(
            guildId,
            event.id,
            i.options.getInteger("game")
          );
          return swapPlayerChoices(
            guild,
            game,
            field,
            query,
            i.options.getString("out")
          );
        })(),
        2200
      );
    }
  } catch {
    // Fail closed on missing/changed games, ambiguous names or slow reads.
  }
  await i.respond(choices);
}
