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
  currentRosterNames,
  overlaps,
  guestRoster,
  participantTeams,
  participantChoices,
  verifiedRosterTeam,
  rosterLocked,
  sameRosterIdentity,
} from "../logic/EventGameRosterState";
import { invitedGameTeams, resolveGameTeam } from "../logic/EventGameRules";
import { eventTeamService } from "../logic/EventTeamService";
import { gameRooms } from "../logic/EventGameRoomState";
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
      currentRosterNames(roster, eligible),
      query
    );
  }
  if (!outgoing) return [];
  // Suggestions are advisory: use the same frozen identity and live reaction
  // checks as execution, and never advertise a substitute on unknown evidence.
  const eligible = (await reads.eligibility(game)).flatMap(
    (row) => row.eligible
  );
  const out = resolveRosterPlayer(
    currentRosterNames(roster, eligible),
    swapPlayerInput(game, outgoing)
  );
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
          : g.status !== "SCHEDULED"
            ? " (" + g.status.toLowerCase() + ")"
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
            const action = i.options.getSubcommand();
            const where = [
              "lock",
              "swap",
              "add",
              "pick",
              "sides",
              "start",
            ].includes(action)
              ? { status: "SCHEDULED" as const }
              : action === "registered"
                ? {
                    status: {
                      in: ["SCHEDULED", "IN_PROGRESS"] as (
                        | "SCHEDULED"
                        | "IN_PROGRESS"
                      )[],
                    },
                  }
                : {};
            const games = await eventGameService.list(guildId, event.id, where);
            return gameNumberChoices(
              action === "move" || action === "rooms"
                ? games.filter(
                    (g) =>
                      ["SCHEDULED", "IN_PROGRESS"].includes(g.status) ||
                      gameRooms(g).length
                  )
                : games,
              query
            );
          }
          if (field === "team" || field === "players") {
            const action = i.options.getSubcommand();
            const number = i.options.getInteger("game");
            const search = query.toLowerCase();
            if (
              field === "team" &&
              ["history", "stats", "export"].includes(action)
            ) {
              const [games, teams] = await Promise.all([
                eventGameService.list(guildId, event.id),
                eventTeamService.list(guildId, event.id),
              ]);
              const names = new Map(teams.map((t) => [t.id, t.name]));
              for (const g of games)
                for (const side of g.sides)
                  for (const t of side.teams)
                    if (!names.has(t.teamId)) names.set(t.teamId, t.name);
              return [...names]
                .filter(([id, name]) =>
                  (id + " " + name).toLowerCase().includes(search)
                )
                .slice(0, 25)
                .map(([value, name]) => ({ value, name: name.slice(0, 100) }));
            }
            if (number === null) return [];
            const game = await eventGameService.get(guildId, event.id, number);
            const teams =
              action === "participants"
                ? participantTeams(game)
                : invitedGameTeams(game).map((t) => ({
                    id: t.teamId,
                    name: t.name,
                    sideId: "",
                  }));
            if (field === "team")
              return teams
                .filter((t) =>
                  (t.id + " " + t.name).toLowerCase().includes(search)
                )
                .slice(0, 25)
                .map((t) => ({ name: t.name.slice(0, 100), value: t.id }));
            const teamInput = i.options.getString("team");
            if (action !== "participants" || !teamInput) return [];
            const team = resolveGameTeam(teamInput, teams);
            const rows = await currentRosterEligibility(prismaClient, game);
            const guests = guestRoster(game);
            const players = rows
              .flatMap((r) => r.eligible)
              .filter((p) =>
                team.sideId
                  ? !guests.some((g) => overlaps(g, p)) &&
                    (p.teamId === team.id ||
                      i.options.getBoolean("substitutions") === true)
                  : guests.some(
                      (g) => g.teamId === team.id && sameRosterIdentity(g, p)
                    )
              );
            const parts = query.split(/[,\s]+/);
            const needle = parts.pop()!.toLowerCase();
            const prefix = parts.filter(Boolean).join(", ");
            return participantChoices(game, team.id, players)
              .filter(
                (p) =>
                  p.minecraftUsername.toLowerCase().includes(needle) &&
                  !parts.some((part) =>
                    [p.signupId, p.discordUserId, p.minecraftUsername].some(
                      (v) => v.toLowerCase() === part.toLowerCase()
                    )
                  )
              )
              .map((p) => ({
                name: p.minecraftUsername,
                value: [prefix, p.discordUserId].filter(Boolean).join(", "),
              }))
              .filter((p) => p.value.length <= 100)
              .slice(0, 25);
          }
          if (field === "winner") {
            const number = i.options.getInteger("game");
            if (number === null) return [];
            const game = await eventGameService.get(guildId, event.id, number);
            return game.sides
              .map((side) => ({
                name: (
                  (side.colour ?? side.label) +
                  " — " +
                  side.teams.map((team) => team.name).join(" + ")
                ).slice(0, 100),
                value: side.id,
              }))
              .filter((side) =>
                side.name.toLowerCase().includes(query.toLowerCase())
              )
              .slice(0, 25);
          }
          if (!["out", "in", "player", "player2", "side"].includes(field))
            return [];
          const game = await resolveRosterGame(
            guildId,
            event.id,
            i.options.getInteger("game")
          );
          if (i.options.getSubcommand() === "pick") {
            if (
              !rosterLocked(game) ||
              game.status !== "SCHEDULED" ||
              game.sides.length < 2
            )
              return [];
            if (field === "side")
              return [
                ...game.sides.map((s) => ({
                  name:
                    (s.colour ?? s.label) +
                    " — " +
                    s.teams.map((t) => t.name).join(" + "),
                  value: s.id,
                })),
                { name: "Unassigned pool", value: "pool" },
              ]
                .filter((s) =>
                  s.name.toLowerCase().includes(query.toLowerCase())
                )
                .slice(0, 25)
                .map((s) => ({ ...s, name: s.name.slice(0, 100) }));
            return rosterPlayerChoices(
              game,
              currentRosterNames(
                effectiveRoster(game),
                (await currentRosterEligibility(prismaClient, game)).flatMap(
                  (row) => row.eligible
                )
              ).filter((p) => !game.teamIds.includes(p.teamId)),
              query
            );
          }
          if (field === "player" || field === "player2") {
            if (!rosterLocked(game) || game.status !== "SCHEDULED") return [];
            const roster = effectiveRoster(game);
            const rows = await currentRosterEligibility(prismaClient, game);
            const eligible = rows
              .filter((row) => verifiedRosterTeam(game, row.teamId))
              .flatMap((row) => row.eligible);
            const other = i.options.getString(
              field === "player" ? "player2" : "player"
            );
            if (other)
              roster.push(
                resolveRosterPlayer(eligible, swapPlayerInput(game, other))
              );
            return rosterPlayerChoices(
              game,
              eligible.filter((p) => !roster.some((r) => overlaps(r, p))),
              query
            );
          }
          if (field !== "out" && field !== "in") return [];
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
