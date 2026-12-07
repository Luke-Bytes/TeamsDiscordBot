import { AnniMap, Team } from "@prisma/client";
import { escapeText } from "../../util/Utils";
import {
  SeasonRecapData,
  SeasonRecapGame,
  SeasonRecapParticipation,
} from "./types";

export const WRAPPED_POLICY = {
  frequent: 2,
  relationship: 4,
  map: 3,
  draft: 5,
  captain: 3,
  form: 5,
  strongRate: 0.75,
  weakRate: 0.25,
  improvement: 0.2,
} as const;

export type Page = "People" | "Journey" | "Maps" | "Achievements";
export type Insight = {
  id: string;
  label: string;
  line: string;
  page: Page;
  score: number;
  sample: number;
  group: string;
  negative?: boolean;
  identity?: string;
};
export type PersonalRow = {
  game: SeasonRecapGame;
  gp: SeasonRecapParticipation;
  index: number;
  won: boolean;
};
export type WrappedContext = {
  data: SeasonRecapData;
  games: SeasonRecapGame[];
  rows: PersonalRow[];
  playerId: string;
  name: (id: string) => string;
  ordered: boolean;
  complete: boolean;
  personalOrdered: boolean;
  personalComplete: boolean;
};

export function safeName(value: string | null | undefined) {
  return value && /^[A-Za-z0-9_]{1,16}$/.test(value)
    ? escapeText(value)
    : "Unknown Player";
}
export const validDate = (date: Date) =>
  date instanceof Date && Number.isFinite(date.getTime());
const validTeam = (team: Team) => team === Team.RED || team === Team.BLUE;
const knownMaps = new Set<string>(Object.values(AnniMap));
export const knownMap = (map: string | null | undefined): map is string =>
  typeof map === "string" && knownMaps.has(map);
export const wins = (rows: { won: boolean }[]) =>
  rows.filter((row) => row.won).length;
export const rate = (rows: { won: boolean }[]) =>
  rows.length ? wins(rows) / rows.length : 0;
export const record = (games: number, won: number) => `${won}W–${games - won}L`;
export const percent = (n: number) => `${Math.round(n * 100)}%`;

/** Collapse exact duplicates; reject conflicting teams or duplicate game IDs.
 * Optional fields on duplicate participations are retained only if identical. */
export function buildWrappedContext(
  data: SeasonRecapData,
  playerId: string
): WrappedContext {
  const ids = new Map<string, number>();
  for (const game of data.games) ids.set(game.id, (ids.get(game.id) ?? 0) + 1);
  const games: SeasonRecapGame[] = [];
  let complete = true;
  let personalComplete = true;
  const reject = (game: SeasonRecapGame) => {
    complete = false;
    if (game.gameParticipations.some((p) => p.playerId === playerId))
      personalComplete = false;
  };
  for (const game of data.games) {
    if (!game.finished) continue;
    if (!game.id || ids.get(game.id) !== 1 || !validTeam(game.winner)) {
      reject(game);
      continue;
    }
    const parts = new Map<string, SeasonRecapParticipation>();
    let invalid = false;
    for (const gp of game.gameParticipations) {
      if (!gp.playerId || !validTeam(gp.team)) {
        invalid = true;
        break;
      }
      const previous = parts.get(gp.playerId);
      if (previous && previous.team !== gp.team) {
        invalid = true;
        break;
      }
      parts.set(
        gp.playerId,
        previous
          ? {
              ...previous,
              mvp: previous.mvp === true && gp.mvp === true,
              captain: previous.captain === true && gp.captain === true,
              draftSlotPlacement:
                previous.draftSlotPlacement === gp.draftSlotPlacement &&
                previous.captain === gp.captain
                  ? gp.draftSlotPlacement
                  : null,
              votedForAMVP:
                previous.votedForAMVP === gp.votedForAMVP
                  ? gp.votedForAMVP
                  : null,
            }
          : gp
      );
    }
    const gameParticipations = [...parts.values()].sort((a, b) =>
      a.playerId.localeCompare(b.playerId)
    );
    if (
      invalid ||
      !gameParticipations.some((p) => p.team === Team.RED) ||
      !gameParticipations.some((p) => p.team === Team.BLUE)
    ) {
      reject(game);
      continue;
    }
    games.push({ ...game, gameParticipations });
  }
  games.sort(
    (a, b) =>
      (validDate(a.endTime) ? a.endTime.getTime() : Infinity) -
        (validDate(b.endTime) ? b.endTime.getTime() : Infinity) ||
      a.id.localeCompare(b.id)
  );
  const isOrdered = (list: SeasonRecapGame[]) =>
    list.every(
      (game, i) =>
        validDate(game.endTime) &&
        (!validDate(game.startTime) || game.startTime <= game.endTime) &&
        (!i || list[i - 1].endTime < game.endTime)
    );
  const ordered = isOrdered(games);
  const names = new Map<string, string>();
  for (const game of games)
    for (const gp of game.gameParticipations) {
      if (gp.player?.latestIGN)
        names.set(gp.playerId, safeName(gp.player.latestIGN));
    }
  for (const stats of data.playerStats)
    if (stats.player?.latestIGN)
      names.set(stats.playerId, safeName(stats.player.latestIGN));
  const rows: PersonalRow[] = [];
  games.forEach((game, index) => {
    const gp = game.gameParticipations.find((p) => p.playerId === playerId);
    if (gp) rows.push({ game, gp, index, won: gp.team === game.winner });
  });
  return {
    data,
    games,
    rows,
    playerId,
    name: (id) => names.get(id) ?? "Unknown Player",
    ordered,
    complete,
    personalOrdered: isOrdered(rows.map((row) => row.game)),
    personalComplete,
  };
}

export function insight(
  id: string,
  label: string,
  line: string,
  page: Page,
  score: number,
  sample: number,
  group = id,
  extra: Pick<Insight, "negative" | "identity"> = {}
): Insight {
  return { id, label, line, page, score, sample, group, ...extra };
}
