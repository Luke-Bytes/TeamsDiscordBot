import { Prisma, SeasonType, Team } from "@prisma/client";
import { prismaClient } from "../../database/prismaClient";
import { scenarioMetadata } from "../scenarios/ScenarioMetadata";

const participationSelect = {
  gameId: true,
  ignUsed: true,
  team: true,
  captain: true,
  mvp: true,
  game: {
    select: {
      endTime: true,
      startTime: true,
      settings: { select: { map: true } },
      winner: true,
      type: true,
      doubleElo: true,
      eloRated: true,
      organiserNoElo: true,
      unratedReason: true,
      scenarioId: true,
    },
  },
} satisfies Prisma.GameParticipationSelect;

export type HistoryParticipation = Prisma.GameParticipationGetPayload<{
  select: typeof participationSelect;
}>;

export type HistoryMatch = {
  map: string;
  date: number | undefined;
  duration: number | undefined;
  result: "win" | "loss" | "unknown";
  team: Team;
  ign: string;
  captain: boolean;
  mvp: boolean;
  rated: boolean | undefined;
  doubleElo: boolean;
  eloChange: number | undefined;
  selection: string | undefined;
  scenario: string | undefined;
};

export type MatchHistory = {
  matches: HistoryMatch[];
  wins: number;
  losses: number;
  captains: number;
  mvps: number;
};

const teamSelections = {
  DRAFT: "Draft",
  SNAKE_DRAFT: "Snake draft",
  RANDOMISED: "Random",
  ELO: "Elo-balanced",
  BALANCE: "Balanced",
};

function validTime(date: Date | undefined): number | undefined {
  const value = date?.getTime();
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function isPlayingTeam(team: Team): boolean {
  return team === Team.RED || team === Team.BLUE;
}

function mapName(map: string | undefined): string {
  if (!map) return "Unknown map";
  const name = map.replace(/1V1$/, "").toLowerCase();
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function scenarioName(id: string | null): string | undefined {
  return id && Object.prototype.hasOwnProperty.call(scenarioMetadata, id)
    ? scenarioMetadata[id as keyof typeof scenarioMetadata].name
    : undefined;
}

/** Checkpoints are post-match Elo, including bonuses and any saved correction.
 * Never bridge missing rated/ambiguous games or guess the order of tied dates. */
export function buildMatchHistory(
  participations: HistoryParticipation[],
  checkpoints: { gameId: string; elo: number }[],
  legacyRatingIds: ReadonlySet<string>,
  seasonType: SeasonType | null
): MatchHistory {
  const ordered = [...participations].sort(
    (a, b) =>
      (validTime(a.game.endTime) ?? 0) - (validTime(b.game.endTime) ?? 0) ||
      a.gameId.localeCompare(b.gameId)
  );
  const history = new Map(checkpoints.map((h) => [h.gameId, h.elo]));
  const ids = new Set(ordered.map((p) => p.gameId));
  // Orphaned or duplicate checkpoints mean we cannot establish a reliable chain.
  const consistent =
    history.size === checkpoints.length &&
    checkpoints.every((h) => ids.has(h.gameId));
  // The persisted seasonal stats default and last-game correction both use 1000.
  let previous: number | undefined = 1000;
  const matches: HistoryMatch[] = ordered.map((p, i) => {
    const game = p.game;
    const date = validTime(game.endTime);
    const start = validTime(game.startTime);
    const tied =
      date === undefined ||
      (i > 0 && validTime(ordered[i - 1].game.endTime) === date) ||
      (i + 1 < ordered.length &&
        validTime(ordered[i + 1].game.endTime) === date);
    const checkpoint = history.get(p.gameId);
    const hasCheckpoint =
      checkpoint !== undefined && Number.isInteger(checkpoint);
    const explicit = legacyRatingIds.has(p.gameId) ? null : game.eloRated;
    const rated =
      explicit ??
      (hasCheckpoint
        ? true
        : game.organiserNoElo ||
            game.unratedReason ||
            seasonType === SeasonType.RELAXED
          ? false
          : undefined);
    let eloChange: number | undefined;
    if (rated === true && hasCheckpoint && !tied) {
      if (consistent && previous !== undefined)
        eloChange = checkpoint - previous;
      previous = checkpoint;
    } else if (rated !== false || history.has(p.gameId)) {
      previous = undefined;
    }

    return {
      map: mapName(game.settings?.map),
      date,
      duration:
        start !== undefined && date !== undefined && date > start
          ? Math.max(1, Math.round((date - start) / 60_000))
          : undefined,
      result:
        isPlayingTeam(p.team) && isPlayingTeam(game.winner)
          ? p.team === game.winner
            ? "win"
            : "loss"
          : "unknown",
      team: p.team,
      ign: p.ignUsed,
      captain: p.captain,
      mvp: p.mvp,
      rated,
      doubleElo: rated === true && game.doubleElo === true,
      eloChange,
      selection: game.type ? teamSelections[game.type] : undefined,
      scenario: scenarioName(game.scenarioId),
    };
  });

  return {
    matches: matches.reverse(),
    wins: matches.filter((m) => m.result === "win").length,
    losses: matches.filter((m) => m.result === "loss").length,
    captains: matches.filter((m) => m.captain).length,
    mvps: matches.filter((m) => m.mvp).length,
  };
}

export async function loadMatchHistory(
  playerId: string,
  seasonId: string,
  seasonType: SeasonType | null
): Promise<MatchHistory> {
  // Keep reads in one snapshot so a concurrent match correction cannot mix
  // old participation rows with new Elo checkpoints.
  return prismaClient.$transaction(async (tx) => {
    const where = { playerId, seasonId, game: { finished: true, seasonId } };
    const parts = await tx.gameParticipation.findMany({
      where,
      select: participationSelect,
    });
    if (!parts.length) return buildMatchHistory([], [], new Set(), seasonType);
    const checkpoints = await tx.eloHistory.findMany({
      where: { playerId, seasonId },
      select: { gameId: true, elo: true },
    });
    // MongoDB/Prisma may materialise the schema default (true) for an absent
    // legacy field. Query absence explicitly instead of trusting that default.
    const legacy = await tx.gameParticipation.findMany({
      where: {
        ...where,
        game: {
          ...where.game,
          OR: [{ eloRated: null }, { eloRated: { isSet: false } }],
        },
      },
      select: { gameId: true },
    });
    return buildMatchHistory(
      parts,
      checkpoints,
      new Set(legacy.map((p) => p.gameId)),
      seasonType
    );
  });
}
