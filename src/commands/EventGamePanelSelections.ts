import type {
  EventGame,
  EventGameOutcome,
  EventGamePlayerSnapshot,
} from "@prisma/client";
import type { Guild } from "discord.js";
import { prismaClient } from "../database/prismaClient";
import { currentRosterEligibility, liveRoster } from "../logic/EventGameRoster";
import {
  effectiveRoster,
  currentRosterNames,
  guestRoster,
  overlaps,
  participantTeams,
  participantChoices,
  sameRosterIdentity,
  verifiedRosterTeam,
} from "../logic/EventGameRosterState";
import { invitedGameTeams } from "../logic/EventGameRules";
import { EventRequestError } from "../logic/EventRequestError";
import { presentationText } from "../util/DiscordPresentation";
import {
  sideSlots,
  sidesInput,
  type GamePanelState,
  type GameTarget,
  type Selection,
  type GameMutation,
  type GameForm,
} from "./EventGamePanelState";
import type { GameChoice } from "./EventGameManagementViews";

function playerChoices(
  game: EventGame,
  players: EventGamePlayerSnapshot[],
  selected: string[] = []
): GameChoice[] {
  const teams = new Map(invitedGameTeams(game).map((t) => [t.teamId, t.name]));
  return [...players]
    .sort(
      (a, b) =>
        a.minecraftUsername.localeCompare(b.minecraftUsername) ||
        a.signupId.localeCompare(b.signupId)
    )
    .map((p) => ({
      value: p.signupId,
      label: (selected.includes(p.signupId) ? "✓ " : "") + p.minecraftUsername,
      description:
        (teams.get(p.teamId) ?? "Event team") +
        (p.sideId ? " · " + sideName(game, p.sideId) : " · Unassigned"),
    }));
}

export function sideChoices(game: EventGame): GameChoice[] {
  return game.sides.map((side) => ({
    label: side.colour ?? side.label,
    value: side.id,
    description: side.teams.map((t) => t.name).join(" + "),
  }));
}

export function selectionChoices(
  game: EventGame,
  selection: Selection
): GameChoice[] {
  switch (selection.mode) {
    case "add":
    case "participant-player":
      return playerChoices(game, selection.players, selection.selected);
    case "swap-out":
    case "swap-in":
    case "guest":
      return playerChoices(game, selection.players);
    case "guest-side":
      return [
        ...sideChoices(game),
        { label: "Unassigned guest pool", value: "pool" },
      ];
    case "side-team":
      return invitedGameTeams(game).map((t) => ({
        value: t.teamId,
        label: t.name,
        description: selection.assignment[t.teamId] ?? "Not selected",
      }));
    case "team-side":
      return [
        ...sideSlots.map((slot) => ({
          label: slot[0] + slot.slice(1).toLowerCase(),
          value: slot,
        })),
        { label: "Leave in guest pool", value: "pool" },
      ];
    case "outcome":
      return [
        ...(game.sides.length >= 2
          ? [
              { label: "Win", value: "WIN" },
              { label: "Draw", value: "DRAW" },
              { label: "Forfeit", value: "FORFEIT" },
            ]
          : []),
        { label: "Void", value: "VOID" },
        { label: "Abandoned", value: "ABANDONED" },
        { label: "Cancelled", value: "CANCELLED" },
      ];
    case "winner":
      return sideChoices(game);
    case "forfeit":
      return sideChoices(game)
        .filter((s) => s.value !== selection.winner)
        .map((s) => ({
          ...s,
          label: (selection.forfeits.includes(s.value) ? "✓ " : "") + s.label,
        }));
    case "participant-team":
      return participantTeams(game).map((t) => ({
        value: t.id,
        label: t.name,
        description: game.recordedTeamIds.includes(t.id)
          ? "Already recorded — correction"
          : "Not recorded",
      }));
    case "classification":
      return [
        { label: "Practice", value: "PRACTICE" },
        { label: "Official", value: "OFFICIAL" },
      ];
  }
}

export function selectionState(
  target: GameTarget,
  selection: Selection,
  page = 0
): GamePanelState {
  return {
    ...target,
    kind: "select",
    selection,
    choices: selectionChoices(target.game, selection),
    page,
  };
}

function confirm(
  target: GameTarget,
  mutation: GameMutation,
  description: string
): GamePanelState {
  return { ...target, kind: "confirm", mutation, description };
}

function form(target: GameTarget, data: GameForm): GamePanelState {
  return { ...target, kind: "form", data };
}

export async function beginGameSelection(
  guild: Guild,
  target: GameTarget,
  action: string
): Promise<GamePanelState> {
  const g = target.game;
  const roster = effectiveRoster(g);
  switch (action) {
    case "add": {
      const rows = await currentRosterEligibility(prismaClient, g);
      return selectionState(target, {
        mode: "add",
        selected: [],
        players: rows
          .filter((row) => verifiedRosterTeam(g, row.teamId))
          .flatMap((row) => row.eligible)
          .filter((p) => !roster.some((r) => overlaps(r, p))),
      });
    }
    case "swap":
    case "guest": {
      const rows = await currentRosterEligibility(prismaClient, g);
      const current = currentRosterNames(
        roster,
        rows.flatMap((r) => r.eligible)
      );
      return action === "swap"
        ? selectionState(target, { mode: "swap-out", players: current })
        : selectionState(target, {
            mode: "guest",
            players: current.filter((p) => !g.teamIds.includes(p.teamId)),
          });
    }
    case "sides":
      return selectionState(target, { mode: "side-team", assignment: {} });
    case "result":
      return selectionState(target, { mode: "outcome" });
    case "participants":
      return selectionState(target, { mode: "participant-team" });
    case "classify":
      return selectionState(target, { mode: "classification" });
    case "cancel-availability":
      return form(target, { form: "cancel-availability" });
    case "lock":
      return confirm(
        target,
        { action },
        "Lock the verified registration roster? New reactions will volunteer as substitutes. Unknown evidence remains incomplete."
      );
    case "start":
      return confirm(
        target,
        { action },
        "Record the actual start time as now? This does not move players."
      );
    case "rooms":
      return confirm(
        target,
        { action },
        "Prepare temporary side voice and text channels?"
      );
    case "move":
      return confirm(
        target,
        { action },
        "Prepare side rooms and move connected eligible roster players to their assigned side?"
      );
    case "return":
      return confirm(
        target,
        { action },
        "Return eligible occupants of this match’s temporary side rooms to team picking?"
      );
    case "clear":
      return confirm(
        target,
        { action },
        "Delete this match’s temporary rooms, including their text history? Occupied voice rooms prevent cleanup. Permanent event-team rooms are preserved."
      );
    case "publish":
      return confirm(
        target,
        { action },
        "Retry pending announcements and missing reaction seeds? Uncertain sends will not be repeated."
      );
    case "recover":
      return confirm(
        target,
        { action },
        "Refresh saved announcements without sending new ones or changing reactions?"
      );
    default:
      throw new EventRequestError("This action is no longer available.");
  }
}

function toggle(values: string[], value: string) {
  return values.includes(value)
    ? values.filter((v) => v !== value)
    : [...values, value];
}
function playerName(players: EventGamePlayerSnapshot[], id: string) {
  return presentationText(
    players.find((p) => p.signupId === id)?.minecraftUsername ??
      "Selected player"
  );
}
function sideName(game: EventGame, id: string) {
  const side = game.sides.find((s) => s.id === id);
  return side ? (side.colour ?? side.label) : "Guest pool";
}
export async function chooseGameSelection(
  guild: Guild,
  target: Extract<GamePanelState, { kind: "select" }>,
  value: string
): Promise<GamePanelState> {
  const { game: g, selection: s } = target;
  const again = (selection: Selection) =>
    selectionState(target, selection, target.page);
  switch (s.mode) {
    case "add": {
      const selected = toggle(s.selected, value);
      if (selected.length > 2)
        throw new EventRequestError("Select at most two players per addition.");
      return again({ ...s, selected });
    }
    case "swap-out": {
      const outgoing = s.players.find((p) => p.signupId === value)!;
      const row = (await liveRoster(guild, g, [outgoing.teamId]))[0];
      if (!row?.verified)
        throw new EventRequestError(
          "Substitute availability could not be verified."
        );
      return selectionState(target, {
        mode: "swap-in",
        outgoing: value,
        players: row.substitutes,
      });
    }
    case "swap-in":
      return confirm(
        target,
        { action: "swap", outgoing: s.outgoing, incoming: value },
        `Replace **${playerName(effectiveRoster(g), s.outgoing)}** with **${playerName(s.players, value)}**? The original registration snapshot is preserved.`
      );
    case "guest":
      return selectionState(target, { mode: "guest-side", player: value });
    case "guest-side":
      return confirm(
        target,
        { action: "pick", player: s.player, side: value },
        `Assign **${playerName(effectiveRoster(g), s.player)}** to **${sideName(g, value)}**? Permanent team membership will not change.`
      );
    case "side-team":
      return selectionState(target, {
        mode: "team-side",
        assignment: s.assignment,
        team: value,
      });
    case "team-side":
      return selectionState(target, {
        mode: "side-team",
        assignment: { ...s.assignment, [s.team]: value },
      });
    case "outcome":
      if (value === "WIN" || value === "FORFEIT")
        return selectionState(target, { mode: "winner", outcome: value });
      return form(target, {
        form: "result",
        outcome: value as EventGameOutcome,
      });
    case "winner":
      if (s.outcome === "FORFEIT")
        return selectionState(target, {
          mode: "forfeit",
          winner: value,
          forfeits: [],
        });
      return form(target, { form: "result", outcome: "WIN", winner: value });
    case "forfeit":
      return again({ ...s, forfeits: toggle(s.forfeits, value) });
    case "participant-team": {
      const team = participantTeams(g).find((t) => t.id === value)!;
      const rows = await currentRosterEligibility(prismaClient, g);
      const guests = guestRoster(g);
      const players = rows
        .flatMap((r) => r.eligible)
        .filter((p) =>
          team.sideId
            ? p.teamId === value && !guests.some((guest) => overlaps(p, guest))
            : guests.some(
                (guest) =>
                  sameRosterIdentity(p, guest) && guest.teamId === value
              )
        );
      return selectionState(target, {
        mode: "participant-player",
        team: value,
        players: participantChoices(g, value, players),
        selected: g.participants
          .filter((p) => p.teamId === value)
          .map((p) => p.signupId),
      });
    }
    case "participant-player":
      return again({ ...s, selected: toggle(s.selected, value) });
    case "classification":
      return form(target, {
        form: "classification",
        type: value as "PRACTICE" | "OFFICIAL",
      });
  }
}

export function saveGameSelection(
  target: Extract<GamePanelState, { kind: "select" }>
): GamePanelState {
  const { selection: s, game: g } = target;
  if (s.mode === "add" && s.selected.length)
    return confirm(
      target,
      { action: "add", players: s.selected },
      `Append **${s.selected.map((id) => playerName(s.players, id)).join(", ")}** to the locked roster? No starter will be removed.`
    );
  if (s.mode === "side-team") {
    const sides = sidesInput(s.assignment);
    if (sides.split("|").length < 2)
      throw new EventRequestError(
        "Assign teams to at least two different sides."
      );
    const lines = sideSlots
      .map((slot) => {
        const teams = invitedGameTeams(g).filter(
          (t) => s.assignment[t.teamId] === slot
        );
        return teams.length
          ? slot + ": " + teams.map((t) => presentationText(t.name)).join(" + ")
          : "";
      })
      .filter(Boolean);
    return confirm(
      target,
      { action: "sides", sides },
      "Save this side configuration?\n" + lines.join("\n")
    );
  }
  if (s.mode === "forfeit" && s.forfeits.length)
    return form(target, {
      form: "result",
      outcome: "FORFEIT",
      winner: s.winner,
      forfeits: s.forfeits.join("|"),
    });
  if (s.mode === "participant-player") {
    if (g.recordedTeamIds.includes(s.team))
      return form(target, {
        form: "participant-correction",
        team: s.team,
        players: s.selected,
      });
    return confirm(
      target,
      { action: "participants", team: s.team, players: s.selected },
      `Record ${s.selected.length} actual participants: ${s.selected.map((id) => playerName(s.players, id)).join(", ") || "none"}? Only explicitly selected players will be recorded.`
    );
  }
  throw new EventRequestError("Make the required selections first.");
}

export function selectionPrompt(selection: Selection): {
  title: string;
  description: string;
  save: boolean;
} {
  switch (selection.mode) {
    case "add":
      return {
        title: "Add late players",
        description: `Select one or two eligible players. ${selection.selected.length} selected. Select again to remove. An explicit late addition does not require a reaction.`,
        save: true,
      };
    case "swap-out":
      return {
        title: "Swap starter",
        description: "Select the locked player to replace.",
        save: false,
      };
    case "swap-in":
      return {
        title: "Choose substitute",
        description:
          "Only verified available same-team substitutes are listed.",
        save: false,
      };
    case "guest":
      return {
        title: "Pick guests",
        description:
          "Choose a locked player from an unselected permanent team. Current side assignments are shown; assigned guests may be returned to the pool.",
        save: false,
      };
    case "guest-side":
      return {
        title: "Assign guest",
        description:
          "Choose the destination side or return this player to the unassigned pool.",
        save: false,
      };
    case "side-team":
      return {
        title: "Build playing sides",
        description:
          "Choose a team, then assign it to a colour. Repeat for allies and opponents; unselected teams remain in the guest pool. Save only when the composition is ready.",
        save: true,
      };
    case "team-side":
      return {
        title: "Choose team’s side",
        description: "Teams with the same colour play together.",
        save: false,
      };
    case "outcome":
      return {
        title: "Match outcome",
        description:
          "Choose the actual result. A saved result does not imply actual player attendance.",
        save: false,
      };
    case "winner":
      return {
        title: "Winning side",
        description: "Select the winner.",
        save: false,
      };
    case "forfeit":
      return {
        title: "Forfeiting sides",
        description: `Select each forfeiting side. ${selection.forfeits.length} selected.`,
        save: true,
      };
    case "participant-team":
      return {
        title: "Actual participation",
        description:
          "Choose a playing team or original guest team. Registration and voice attendance are not automatically recorded as participation.",
        save: false,
      };
    case "participant-player":
      return {
        title: "Actual players",
        description: `Select players who actually participated, not merely registered. ${selection.selected.length} selected. Save an empty list only if nobody participated. For cross-team substitutes use /event-game participants.`,
        save: true,
      };
    case "classification":
      return {
        title: "Match classification",
        description:
          "Choose the correct classification and provide an audit reason.",
        save: false,
      };
  }
}
