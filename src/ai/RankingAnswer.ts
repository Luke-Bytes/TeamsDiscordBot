import { escapeText } from "../util/Utils";
import { getStatisticalRanking, RankMetric } from "./StatisticalRankings";

type Result = Awaited<ReturnType<typeof getStatisticalRanking>>;
const labels: Record<RankMetric, string> = {
  games: "games played",
  wins: "wins",
  losses: "losses",
  win_rate: "win rate",
  mvps: "MVPs",
  captain_games: "captain games",
  captain_wins: "captain wins",
  captain_losses: "captain losses",
  captain_win_rate: "captain win rate",
  elo: "Elo",
  winning_streak: "longest single-season winning streak",
  losing_streak: "longest single-season losing streak",
};

export function rankingFailure(result: Result): string {
  if (result.status === "ambiguous_player")
    return "More than one player matches that IGN. Please mention the member you mean.";
  if (result.status === "player_not_found")
    return "I couldn't find the linked player or matching current IGN.";
  if (result.status === "season_not_found")
    return "I couldn't find that FW season.";
  if (result.status === "unsupported")
    return "That statistic isn't available for the requested season or scope. Elo rankings require a Ranked season.";
  if (result.status === "no_games")
    return "No players qualify for that ranking in the requested timeframe.";
  if (
    result.status === "not_eligible" &&
    "unranked" in result &&
    result.unranked?.length
  ) {
    const reasons: Record<string, string> = {
      no_stats: "no FW stats for that timeframe",
      no_games: "no completed games",
      no_captain_games: "no recorded captain games",
      outside_filters: "doesn't meet those game-count filters",
    };
    return result.unranked
      .map((p) => `${escapeText(p.player)}: ${reasons[p.reason]}.`)
      .join("\n");
  }
  return "I couldn't calculate a complete ranking from the FW stats right now.";
}

/** Render only the trusted, bounded tool projection, not model-generated values. */
export function formatStatisticalRanking(
  result: Result,
  individual: boolean
): string {
  if (
    result.status !== "ok" ||
    !("entries" in result) ||
    !result.entries?.length
  )
    return rankingFailure(result);
  const label = labels[result.metric];
  const scope =
    result.season !== undefined
      ? `Season ${result.season} (${result.seasonType === "RANKED" ? "Ranked" : "Relaxed"})`
      : result.seasonType === "ALL"
        ? "FW career"
        : `FW ${result.seasonType === "RANKED" ? "Ranked" : "Relaxed"} career`;
  const filters = Object.entries(result.filters).map(
    ([key, value]) =>
      `${key.startsWith("min") ? "at least" : "at most"} ${value} ${key.endsWith("CaptainGames") ? "captain games" : "games"}`
  );
  const timeframe =
    scope +
    (filters.length ? `; ${filters.join(", ")}` : "") +
    (result.metric === "elo" ? "; unofficial, played games only" : "");
  const entries = result.entries;
  const value = (row: (typeof entries)[number]) => {
    if (row.numerator !== undefined && row.denominator !== undefined)
      return `${row.value}% (${row.numerator}/${row.denominator} ${result.metric === "captain_win_rate" ? "captain games" : "games"})`;
    return `${row.value} ${result.metric === "elo" ? "Elo" : label === "games played" ? "games" : label.includes("streak") ? "games" : label}${result.metric === "games" ? "" : ` (${row.gamesPlayed} games played${row.captainGames !== undefined ? `, ${row.captainGames} as captain` : ""})`}`;
  };
  const position = (row: (typeof entries)[number]) =>
    `${row.tied > 1 ? "joint " : ""}#${row.rank}`;
  const direction = result.direction === "ascending" ? "Lowest" : "Highest";
  if (individual && entries.length === 1 && !result.unranked?.length) {
    const row = entries[0];
    return `**${escapeText(row.player)}** is ${position(row)} of ${result.population} by ${label} (${timeframe}${result.direction === "ascending" ? ", lowest first" : ""}): ${value(row)}.`;
  }
  const rows = entries.map((row) => {
    const shown = entries.filter((other) => other.rank === row.rank).length;
    const remaining = row.tied - shown;
    const tieNote =
      remaining > 0 && entries.find((other) => other.rank === row.rank) === row
        ? ` (${remaining} more tied)`
        : "";
    return `${position(row)} ${escapeText(row.player)} — ${value(row)}${tieNote}`;
  });
  return `**${direction} ${label} — ${timeframe}**\n${rows.join("\n")}\n${result.population} eligible players.`;
}
