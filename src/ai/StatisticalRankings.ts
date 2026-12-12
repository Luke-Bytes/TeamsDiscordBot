import { Prisma, SeasonType, Team } from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import { SeasonService } from "../database/SeasonService";

export const RANK_METRICS = [
  "games",
  "wins",
  "losses",
  "win_rate",
  "mvps",
  "captain_games",
  "captain_wins",
  "captain_losses",
  "captain_win_rate",
  "elo",
  "winning_streak",
  "losing_streak",
] as const;
export const RANK_SCOPES = ["career", "current", "season", "previous"] as const;
export const RANK_TYPES = ["ranked", "relaxed"] as const;
export const RANK_FILTERS = [
  "minGames",
  "maxGames",
  "minCaptainGames",
  "maxCaptainGames",
] as const;
export type RankMetric = (typeof RANK_METRICS)[number];
export type RankArgs = {
  metric: RankMetric;
  scope?: (typeof RANK_SCOPES)[number];
  season?: number;
  seasonType?: (typeof RANK_TYPES)[number];
  direction?: "ascending" | "descending";
  limit?: number;
  ign?: string;
  self?: boolean;
  compareIgn?: string;
} & Partial<Record<(typeof RANK_FILTERS)[number], number>>;

export const rankingProperties = {
  metric: { type: "string", enum: [...RANK_METRICS] },
  scope: { type: "string", enum: [...RANK_SCOPES] },
  season: { type: "integer", minimum: 1, maximum: 10000 },
  seasonType: { type: "string", enum: [...RANK_TYPES] },
  direction: { type: "string", enum: ["ascending", "descending"] },
  limit: { type: "integer", minimum: 1, maximum: 10 },
  ign: {
    type: "string",
    pattern: "^[A-Za-z0-9_]{3,16}$",
    minLength: 3,
    maxLength: 16,
  },
  self: { type: "boolean" },
  compareIgn: {
    type: "string",
    pattern: "^[A-Za-z0-9_]{3,16}$",
    minLength: 3,
    maxLength: 16,
  },
  ...Object.fromEntries(
    RANK_FILTERS.map((key) => [
      key,
      { type: "integer", minimum: 0, maximum: 5000 },
    ])
  ),
};

export function validRankArgs(a: Record<string, unknown>): a is RankArgs {
  const integer = (v: unknown, min: number, max: number) =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
  return (
    Object.keys(a).every((k) =>
      Object.prototype.hasOwnProperty.call(rankingProperties, k)
    ) &&
    RANK_METRICS.some((v) => v === a.metric) &&
    (a.scope === undefined || RANK_SCOPES.some((v) => v === a.scope)) &&
    (a.seasonType === undefined ||
      RANK_TYPES.some((v) => v === a.seasonType)) &&
    (a.direction === undefined ||
      a.direction === "ascending" ||
      a.direction === "descending") &&
    (a.limit === undefined || integer(a.limit, 1, 10)) &&
    (a.ign === undefined ||
      (typeof a.ign === "string" && /^[A-Za-z0-9_]{3,16}$/.test(a.ign))) &&
    (a.self === undefined || typeof a.self === "boolean") &&
    !(a.self && a.ign !== undefined) &&
    (a.compareIgn === undefined ||
      ((a.self === true || a.ign !== undefined) &&
        typeof a.compareIgn === "string" &&
        /^[A-Za-z0-9_]{3,16}$/.test(a.compareIgn))) &&
    (a.season === undefined || integer(a.season, 1, 10000)) &&
    (a.scope === "season"
      ? a.season !== undefined
      : a.scope === undefined || a.season === undefined) &&
    RANK_FILTERS.every((k) => a[k] === undefined || integer(a[k], 0, 5000)) &&
    Number(a.minGames ?? 0) <= Number(a.maxGames ?? 5000) &&
    Number(a.minCaptainGames ?? 0) <= Number(a.maxCaptainGames ?? 5000)
  );
}

const MAX_POPULATION = 10000;
type Value = { numerator: number; denominator: number };
export function compareRankValues(a: Value, b: Value): number {
  const delta =
    BigInt(a.numerator) * BigInt(b.denominator) -
    BigInt(b.numerator) * BigInt(a.denominator);
  return delta > 0n ? 1 : delta < 0n ? -1 : 0;
}

/** Complete grouped population; no per-player match queries or sampled rankings. */
export async function getStatisticalRanking(
  args: RankArgs,
  discordUserId: string
) {
  const scope =
    args.scope ??
    (args.season !== undefined
      ? "season"
      : args.metric === "elo"
        ? "current"
        : "career");
  const direction = args.direction ?? "descending";
  const filters = Object.fromEntries(
    RANK_FILTERS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]])
  );
  const metadata = {
    metric: args.metric,
    requestedScope: scope,
    direction,
    filters,
  };
  const lookup = (ign: string) =>
    prismaClient.player.findMany({
      where: { latestIGN: { equals: ign, mode: "insensitive" } },
      select: { id: true, latestIGN: true },
      take: 2,
    });
  const [target, other] = await Promise.all([
    args.self
      ? prismaClient.player.findUnique({
          where: { discordSnowflake: discordUserId },
          select: { id: true, latestIGN: true },
        })
      : args.ign
        ? lookup(args.ign)
        : undefined,
    args.compareIgn ? lookup(args.compareIgn) : [],
  ]);
  if ((Array.isArray(target) && target.length > 1) || other.length > 1)
    return { status: "ambiguous_player", ...metadata };
  const player = Array.isArray(target) ? target[0] : target;
  if (
    ((args.self || args.ign) && !player) ||
    (args.compareIgn && !other.length)
  )
    return { status: "player_not_found", ...metadata };
  const targets = player
    ? [player, ...other.filter((p) => p.id !== player.id)]
    : [];
  const publicName = (ign: string | null | undefined) =>
    ign && /^[A-Za-z0-9_]{3,16}$/.test(ign) ? ign : "Unknown";

  let season;
  if (scope === "season")
    season = await prismaClient.season.findUnique({
      where: { number: args.season },
    });
  else if (scope !== "career") {
    const active = await SeasonService.getActiveSeason();
    season =
      scope === "current"
        ? active
        : active &&
          (await prismaClient.season.findFirst({
            where: { number: { lt: active.number } },
            orderBy: { number: "desc" },
          }));
  }
  if (scope !== "career" && !season)
    return { status: "season_not_found", ...metadata };
  const type = season
    ? (season.type ?? SeasonType.RANKED)
    : args.seasonType?.toUpperCase();
  const resolved = {
    ...metadata,
    scope,
    season: season?.number,
    seasonType: type ?? "ALL",
  };
  if (
    (season && args.seasonType && type !== args.seasonType.toUpperCase()) ||
    (args.metric === "elo" && (!season || type !== SeasonType.RANKED))
  )
    return { status: "unsupported", ...resolved };
  const seasonWhere = season
    ? { seasonId: season.id }
    : args.seasonType === "ranked"
      ? {
          season: {
            is: {
              OR: [
                { type: SeasonType.RANKED },
                { type: null },
                { type: { isSet: false } },
              ],
            },
          },
        }
      : args.seasonType === "relaxed"
        ? { season: { is: { type: SeasonType.RELAXED } } }
        : {};
  const captain = args.metric.startsWith("captain_");
  const needCaptain =
    captain ||
    args.minCaptainGames !== undefined ||
    args.maxCaptainGames !== undefined;
  const needMvp = args.metric === "mvps";
  const completed: Prisma.GameParticipationWhereInput = {
    ...seasonWhere,
    game: { is: { finished: true } },
  };
  const group = (where: Prisma.GameParticipationWhereInput) =>
    prismaClient.gameParticipation.groupBy({
      by: ["playerId"],
      where,
      _count: { _all: true },
      orderBy: { playerId: "asc" },
      take: MAX_POPULATION + 1,
    });
  const [stats, mvps, captains, captainWins] = await Promise.all([
    prismaClient.playerStats.groupBy({
      by: ["playerId"],
      where: seasonWhere,
      _sum: { wins: true, losses: true },
      _max: { biggestWinStreak: true, biggestLosingStreak: true, elo: true },
      orderBy: { playerId: "asc" },
      take: MAX_POPULATION + 1,
    }),
    needMvp ? group({ ...completed, mvp: true }) : [],
    needCaptain ? group({ ...completed, captain: true }) : [],
    captain && args.metric !== "captain_games"
      ? group({
          ...seasonWhere,
          captain: true,
          OR: [
            {
              team: Team.RED,
              game: { is: { finished: true, winner: Team.RED } },
            },
            {
              team: Team.BLUE,
              game: { is: { finished: true, winner: Team.BLUE } },
            },
          ],
        })
      : [],
  ]);
  if (
    [stats, mvps, captains, captainWins].some(
      (rows) => rows.length > MAX_POPULATION
    )
  )
    return { status: "population_too_large", ...resolved, complete: false };
  const counts = (rows: typeof mvps) =>
    new Map(rows.map((row) => [row.playerId, row._count._all]));
  const mvp = counts(mvps),
    cg = counts(captains),
    cw = counts(captainWins);
  const statsById = new Map(stats.map((row) => [row.playerId, row]));
  // An achievement with no corresponding completed seasonal totals indicates
  // incomplete or inconsistent evidence. Never quietly drop such a player.
  for (const [id, count] of [...mvp, ...cg]) {
    const row = statsById.get(id);
    if (!row || count > (row._sum.wins ?? 0) + (row._sum.losses ?? 0))
      return { status: "incomplete_evidence", ...resolved, complete: false };
  }
  if ([...cw].some(([id, count]) => count > (cg.get(id) ?? 0)))
    return { status: "incomplete_evidence", ...resolved, complete: false };
  const eligible = stats.flatMap((row) => {
    const wins = row._sum.wins ?? 0,
      losses = row._sum.losses ?? 0,
      games = wins + losses;
    const captainGames = cg.get(row.playerId) ?? 0,
      captainWon = cw.get(row.playerId) ?? 0;
    if (
      games <= 0 ||
      games < (args.minGames ?? 0) ||
      games > (args.maxGames ?? Infinity) ||
      captainGames < (args.minCaptainGames ?? 0) ||
      captainGames > (args.maxCaptainGames ?? Infinity) ||
      (captain && !captainGames)
    )
      return [];
    const numerator = {
      games,
      wins,
      losses,
      win_rate: wins,
      mvps: mvp.get(row.playerId) ?? 0,
      captain_games: captainGames,
      captain_wins: captainWon,
      captain_losses: captainGames - captainWon,
      captain_win_rate: captainWon,
      elo: row._max.elo ?? 0,
      winning_streak: row._max.biggestWinStreak ?? 0,
      losing_streak: row._max.biggestLosingStreak ?? 0,
    }[args.metric];
    const denominator =
      args.metric === "win_rate"
        ? games
        : args.metric === "captain_win_rate"
          ? captainGames
          : 1;
    return [{ id: row.playerId, games, captainGames, numerator, denominator }];
  });
  eligible.sort(
    (a, b) =>
      compareRankValues(a, b) * (direction === "ascending" ? 1 : -1) ||
      a.id.localeCompare(b.id)
  );
  const ranked = eligible.map((row, i) => ({
    ...row,
    rank: i === 0 || compareRankValues(row, eligible[i - 1]) !== 0 ? i + 1 : 0,
  }));
  for (let i = 1; i < ranked.length; i++)
    if (!ranked[i].rank) ranked[i].rank = ranked[i - 1].rank;
  const selected = targets.length
    ? ranked.filter((row) => targets.some((p) => p.id === row.id))
    : ranked.slice(0, args.limit ?? 10);
  const population = ranked.length;
  const unranked = targets
    .filter((p) => !selected.some((row) => row.id === p.id))
    .map((p) => {
      const row = statsById.get(p.id);
      const games = (row?._sum.wins ?? 0) + (row?._sum.losses ?? 0);
      return {
        player: publicName(p.latestIGN),
        reason: !row
          ? "no_stats"
          : !games
            ? "no_games"
            : captain && !cg.get(p.id)
              ? "no_captain_games"
              : "outside_filters",
      };
    });
  if (!selected.length)
    return {
      status: targets.length ? "not_eligible" : "no_games",
      ...resolved,
      population,
      complete: true,
      unranked,
    };
  const names = targets.length
    ? targets
    : await prismaClient.player.findMany({
        where: { id: { in: selected.map((row) => row.id) } },
        select: { id: true, latestIGN: true },
      });
  const rate = args.metric.endsWith("_rate");
  const entries = selected.map((row) => ({
    player: publicName(names.find((p) => p.id === row.id)?.latestIGN),
    rank: row.rank,
    tied: ranked.filter((r) => r.rank === row.rank).length,
    value: rate
      ? Number(((100 * row.numerator) / row.denominator).toFixed(1))
      : row.numerator,
    gamesPlayed: row.games,
    ...(needCaptain ? { captainGames: row.captainGames } : {}),
    ...(rate ? { numerator: row.numerator, denominator: row.denominator } : {}),
  }));
  const totals = rate
    ? eligible.reduce(
        (sum, r) => ({
          n: sum.n + r.numerator,
          d: sum.d + r.denominator,
          mean: sum.mean + r.numerator / r.denominator,
        }),
        { n: 0, d: 0, mean: 0 }
      )
    : undefined;
  return {
    status: "ok",
    ...resolved,
    population,
    complete: true,
    entries,
    ...(unranked.length ? { unranked } : {}),
    ...(totals
      ? {
          playerMeanPercent: Number(
            ((100 * totals.mean) / population).toFixed(1)
          ),
          participationWeightedPercent: Number(
            ((100 * totals.n) / totals.d).toFixed(1)
          ),
        }
      : {}),
    note: "Unofficial FW ranking; completed-game seasonal totals, captain metrics exclude non-captains, ties share competition rank. Streaks are within seasons; external archives excluded.",
  };
}
