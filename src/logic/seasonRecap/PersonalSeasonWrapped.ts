import { loadSeasonRecapData } from "./SeasonRecap";
import { SeasonRecapData } from "./types";
import {
  buildWrappedContext,
  Insight,
  Page,
  percent,
  wins,
} from "./wrappedContext";
import { relationshipInsights } from "./wrappedRelationships";
import { journeyInsights } from "./wrappedStories";
import { varietyInsights } from "./wrappedVariety";
import { achievementInsights } from "./wrappedAchievements";
import { draftInsights } from "./wrappedDrafts";
import { ratingInsights, verifiedRatings } from "./wrappedRatings";
import { buildWrappedPresentation } from "./wrappedPresentation";

export type PersonalWrappedField = {
  name: string;
  value: string;
  inline?: boolean;
};
export type PersonalWrappedPage = {
  name: Page;
  fields: PersonalWrappedField[];
};
export type PersonalSeasonWrappedResult = {
  seasonNumber: number;
  playerName: string;
  title: string;
  description: string;
  fields: PersonalWrappedField[];
  footer: string;
  pages: PersonalWrappedPage[];
  summary: {
    games: number;
    wins: number;
    losses: number;
    winRate: number;
    finalElo: number;
    rank: number | null;
    totalPlayers: number;
    percentile: number | null;
    seasonType: string;
  };
};

export async function generatePersonalSeasonWrapped(options: {
  seasonNumber: number;
  playerId: string;
  requireCompleted?: boolean;
}): Promise<PersonalSeasonWrappedResult | null> {
  const data = await loadSeasonRecapData(options.seasonNumber, {
    includeGameSupport: false,
    personal: true,
    requireCompleted: options.requireCompleted,
  });
  return generatePersonalSeasonWrappedFromData(data, options.playerId);
}

export function generatePersonalSeasonWrappedFromData(
  data: SeasonRecapData,
  playerId: string
): PersonalSeasonWrappedResult | null {
  const stats = data.playerStats.find((row) => row.playerId === playerId);
  // Keep the existing aggregate-row prerequisite; all game results below come
  // from the same normalised participation snapshot, never aggregate counts.
  if (!stats || stats.wins + stats.losses === 0) return null;
  const ctx = buildWrappedContext(data, playerId);
  if (!ctx.rows.length) return null;
  const ratings = verifiedRatings(ctx);
  const cards: Insight[] = [
    ...relationshipInsights(ctx),
    ...journeyInsights(ctx),
    ...varietyInsights(ctx),
    ...draftInsights(ctx),
    ...achievementInsights(ctx),
    ...ratingInsights(ctx, ratings),
  ];
  const totalPlayers = new Set(
    ctx.games.flatMap((g) => g.gameParticipations.map((p) => p.playerId))
  ).size;
  // Do not rank players on a mixed eligibility pool or invent a legacy rank.
  const comparable = data.playerStats.filter((s) =>
    ratings.verifiedPlayers.has(s.playerId)
  );
  const rank =
    data.seasonType === "RANKED" &&
    ratings.verifiedPlayers.has(playerId) &&
    comparable.length === totalPlayers
      ? comparable.filter((s) => s.elo > stats.elo).length + 1
      : null;
  const won = wins(ctx.rows),
    games = ctx.rows.length;
  const names = new Set(
    ctx.rows.flatMap((r) =>
      r.game.gameParticipations
        .filter((p) => p.team === r.gp.team && p.playerId !== playerId)
        .map((p) => p.playerId)
    )
  );
  const mvps = ctx.rows.filter((r) => r.gp.mvp === true).length;
  const presentation = buildWrappedPresentation(cards, games);
  const playerName = ctx.name(playerId);
  return {
    seasonNumber: data.seasonNumber,
    playerName,
    title: `🎧 Season ${data.seasonNumber} Wrapped — ${playerName}`,
    description: `**${games} games · ${names.size} teammates · ${mvps} recorded MVPs**\n${won}W–${games - won}L · ${percent(won / games)} win rate`,
    fields: presentation.fields,
    pages: presentation.pages,
    footer: `Season ${data.seasonNumber} • ${games} saved games played`,
    summary: {
      games,
      wins: won,
      losses: games - won,
      winRate: won / games,
      finalElo: stats.elo,
      rank,
      totalPlayers,
      percentile:
        rank !== null && totalPlayers >= 10
          ? ((totalPlayers - rank) / totalPlayers) * 100
          : null,
      seasonType: presentation.identity,
    },
  };
}
