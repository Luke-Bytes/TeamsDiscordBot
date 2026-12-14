import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
} from "discord.js";
import { eventService } from "../logic/EventService";
import { resolveRosterGame } from "../logic/EventGameRoster";
import { eventTeamService } from "../logic/EventTeamService";
import { invitedGameTeams } from "../logic/EventGameRules";
import { EventRequestError } from "../logic/EventRequestError";

export const sideColours = ["red", "blue", "green", "yellow"] as const;
export const sideFields = sideColours.flatMap((colour) => [
  colour,
  colour + "_ally",
]);

const tokens = (value: string) => value.split(",").map((name) => name.trim());

function sideInput(value: string | null, gameId?: string) {
  if (!value?.startsWith("side:")) return value;
  const prefix = "side:" + gameId + ":";
  if (!gameId || !value.startsWith(prefix))
    throw new EventRequestError(
      "A selected team belongs to another game. Select the teams again."
    );
  return value.slice(prefix.length);
}

export function sideSelectionInput(
  options: Pick<ChatInputCommandInteraction["options"], "getString">,
  gameId?: string
) {
  const legacy = options.getString("sides");
  const selected = sideColours.flatMap((colour) => {
    const value = sideInput(options.getString(colour), gameId);
    const ally = sideInput(options.getString(colour + "_ally"), gameId);
    if (value === null && ally === null) return [];
    if (value === null)
      throw new EventRequestError(
        "Select a primary team before adding an ally."
      );
    const allies = [...tokens(value), ...(ally === null ? [] : tokens(ally))];
    if (allies.some((team) => !team || /[+|=]/.test(team)))
      throw new EventRequestError(
        "Separate allied teams with commas, or use their exact team IDs."
      );
    return [colour + "=" + allies.join("+")];
  });
  if (legacy !== null) {
    if (selected.length)
      throw new EventRequestError(
        "Use colour fields or advanced sides, not both."
      );
    return legacy;
  }
  if (selected.length < 2)
    throw new EventRequestError("Select teams for at least two colours.");
  return selected.join("|");
}

export function sideTeamChoices(
  teams: { id: string; name: string }[],
  input: string,
  otherSides: string[]
) {
  const parts = tokens(input);
  const query = parts.pop()!.toLowerCase();
  const chosen = [...parts, ...otherSides.flatMap(tokens)].map((v) =>
    v.toLowerCase()
  );
  return teams
    .filter(
      (team) =>
        !chosen.includes(team.id.toLowerCase()) &&
        !chosen.includes(team.name.toLowerCase()) &&
        (team.name.toLowerCase().includes(query) ||
          team.id.toLowerCase().includes(query))
    )
    .map((team) => {
      const token = /[,+=|]/.test(team.name) ? team.id : team.name;
      return {
        name: [...parts, team.name].join(", ").slice(0, 100),
        value: [...parts, token].join(", "),
      };
    })
    .filter((choice) => choice.value.length <= 100)
    .slice(0, 25);
}

export async function eventGameSideAutocomplete(
  i: AutocompleteInteraction,
  colour: string,
  input: string
) {
  try {
    const number = i.options.getInteger("game");
    if (!i.guildId) {
      await i.respond([]);
      return;
    }
    const event = await eventService.get(
      i.guildId,
      i.options.getString("event") || undefined
    );
    const [game, teams] = await Promise.all([
      resolveRosterGame(i.guildId, event.id, number),
      eventTeamService.list(i.guildId, event.id),
    ]);
    const invited = new Set(invitedGameTeams(game).map((team) => team.teamId));
    await i.respond(
      sideTeamChoices(
        teams.filter((team) => invited.has(team.id) && !team.deletedAt),
        sideInput(input, game.id) ?? "",
        sideFields
          .filter((other) => other !== colour)
          .map((other) => sideInput(i.options.getString(other), game.id) ?? "")
      )
        .map((choice) => ({
          ...choice,
          value: "side:" + game.id + ":" + choice.value,
        }))
        .filter((choice) => choice.value.length <= 100)
    );
  } catch {
    await i.respond([]);
  }
}
