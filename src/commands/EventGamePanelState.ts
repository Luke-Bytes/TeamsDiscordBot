import type {
  EventGame,
  EventGameOutcome,
  EventGamePlayerSnapshot,
} from "@prisma/client";
import type { EmbedBuilder } from "discord.js";
import type { GameChoice } from "./EventGameManagementViews";
import type { RosterEdit } from "./EventGameOperations";

export type GameTarget = { eventId: string; game: EventGame };
export type GameMutation =
  | {
      action:
        | "lock"
        | "start"
        | "rooms"
        | "move"
        | "return"
        | "clear"
        | "publish"
        | "recover";
    }
  | RosterEdit
  | { action: "sides"; sides: string }
  | { action: "participants"; team: string; players: string[]; reason?: string }
  | {
      action: "result";
      outcome: EventGameOutcome;
      winner?: string;
      forfeits?: string;
      placements?: string;
      notes?: string;
      start?: Date | null;
      end?: Date | null;
      reason?: string;
    }
  | { action: "classify"; type: "PRACTICE" | "OFFICIAL"; reason: string }
  | { action: "cancel-availability"; reason: string };

export type Selection =
  | { mode: "add"; players: EventGamePlayerSnapshot[]; selected: string[] }
  | { mode: "swap-out" | "guest"; players: EventGamePlayerSnapshot[] }
  | { mode: "swap-in"; outgoing: string; players: EventGamePlayerSnapshot[] }
  | { mode: "guest-side"; player: string }
  | { mode: "side-team"; assignment: Record<string, string> }
  | { mode: "team-side"; assignment: Record<string, string>; team: string }
  | { mode: "outcome" }
  | { mode: "winner"; outcome: "WIN" | "FORFEIT" }
  | { mode: "forfeit"; winner: string; forfeits: string[] }
  | { mode: "participant-team" }
  | {
      mode: "participant-player";
      team: string;
      players: EventGamePlayerSnapshot[];
      selected: string[];
    }
  | { mode: "classification" };

export type GameForm =
  | {
      form: "result";
      outcome: EventGameOutcome;
      winner?: string;
      forfeits?: string;
    }
  | { form: "participant-correction"; team: string; players: string[] }
  | { form: "classification"; type: "PRACTICE" | "OFFICIAL" }
  | { form: "cancel-availability" };

export type GamePanelState =
  | { kind: "events"; page: number; choices: GameChoice[] }
  | { kind: "games"; eventId: string; page: number; choices: GameChoice[] }
  | (GameTarget & { kind: "game"; choices: GameChoice[]; active: boolean })
  | (GameTarget & {
      kind: "select";
      selection: Selection;
      choices: GameChoice[];
      page: number;
    })
  | (GameTarget & { kind: "report"; pages: EmbedBuilder[]; page: number })
  | (GameTarget & {
      kind: "confirm";
      mutation: GameMutation;
      description: string;
      page?: number;
    })
  | (GameTarget & { kind: "form"; data: GameForm })
  | { kind: "announce"; eventId: string; type: "PRACTICE" | "OFFICIAL" }
  | (GameTarget & { kind: "modal"; data: GameForm; parent: string })
  | {
      kind: "announce-modal";
      eventId: string;
      type: "PRACTICE" | "OFFICIAL";
      parent: string;
    };

export const sideSlots = ["RED", "BLUE", "GREEN", "YELLOW"] as const;
export function sidesInput(assignment: Record<string, string>) {
  return sideSlots
    .map((slot) => ({
      slot,
      ids: Object.entries(assignment)
        .filter(([, side]) => side === slot)
        .map(([id]) => id),
    }))
    .filter(({ ids }) => ids.length)
    .map(({ slot, ids }) => slot + "=" + ids.join("+"))
    .join("|");
}
