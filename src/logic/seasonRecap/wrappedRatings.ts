import { Team } from "@prisma/client";
import {
  DEFAULT_SEASON_RECAP_THRESHOLDS as thresholds,
  SeasonRecapEloHistory,
} from "./types";
import {
  Insight,
  insight,
  WrappedContext,
  record,
  validDate,
  wins,
  knownMap,
} from "./wrappedContext";
import { pretty } from "./formatting";

export type RatedContext = {
  gap: number;
  underdog: boolean;
  balanced: boolean;
};
export function verifiedRatings(ctx: WrappedContext) {
  const matchRatings = new Map<string, RatedContext>();
  const verifiedPlayers = new Set<string>();
  const recovery: { low: number; high: number } = { low: 0, high: 0 };
  const ratedGames = new Set<string>();
  if (ctx.data.seasonType === "RELAXED")
    return { matchRatings, verifiedPlayers, recovery, ratedGames };
  const histories = new Map<
    string,
    Map<string, SeasonRecapEloHistory | null>
  >();
  for (const h of ctx.data.histories) {
    const byPlayer = histories.get(h.gameId) ?? new Map();
    byPlayer.set(
      h.playerId,
      byPlayer.has(h.playerId) ||
        !Number.isSafeInteger(h.elo) ||
        !validDate(h.createdAt)
        ? null
        : h
    );
    histories.set(h.gameId, byPlayer);
  }
  const eligible = new Map<string, "rated" | "unrated" | "unknown">();
  const last = new Map<string, number>(),
    ratedPlayers = new Set<string>();
  const bad = new Set<string>();
  const gameIds = new Set(ctx.games.map((g) => g.id));
  for (const h of ctx.data.histories)
    if (!gameIds.has(h.gameId)) bad.add(h.playerId);
  for (const game of ctx.games) {
    const checkpoint = histories.get(game.id) ?? new Map();
    const full =
      checkpoint.size === game.gameParticipations.length &&
      game.gameParticipations.every((p) => checkpoint.get(p.playerId) != null);
    // Prisma may materialise its legacy default true. A full history is required,
    // just as historical team correction requires one checkpoint per participant.
    const status =
      game.eloRated === false
        ? checkpoint.size
          ? "unknown"
          : "unrated"
        : full
          ? "rated"
          : "unknown";
    eligible.set(game.id, status);
    if (status === "rated") ratedGames.add(game.id);
    for (const p of game.gameParticipations) {
      if (status === "rated") {
        last.set(p.playerId, checkpoint.get(p.playerId)!.elo);
        ratedPlayers.add(p.playerId);
      }
      if (status === "unknown") last.delete(p.playerId);
    }
    const ids = new Set(game.gameParticipations.map((p) => p.playerId));
    for (const id of checkpoint.keys()) if (!ids.has(id)) bad.add(id);
  }
  // A verified double-Elo game does not require chronological context.
  if (!ctx.ordered || !ctx.complete)
    return { matchRatings, verifiedPlayers, recovery, ratedGames };
  const stats = new Map(ctx.data.playerStats.map((s) => [s.playerId, s]));
  const records = new Map<string, { wins: number; losses: number }>();
  for (const game of ctx.games)
    for (const p of game.gameParticipations) {
      const row = records.get(p.playerId) ?? { wins: 0, losses: 0 };
      if (p.team === game.winner) row.wins++;
      else row.losses++;
      records.set(p.playerId, row);
    }
  for (const id of ratedPlayers) {
    const s = stats.get(id),
      r = records.get(id);
    if (
      !bad.has(id) &&
      last.has(id) &&
      last.get(id) === s?.elo &&
      r?.wins === s?.wins &&
      r?.losses === s?.losses
    )
      verifiedPlayers.add(id);
  }
  // Every player starts each legacy Elo season at 1,000. Seed only players
  // whose saved results and final checkpoint reconcile with seasonal stats.
  // An unknown match deletes this baseline just like any later checkpoint;
  // never recreate it after a gap.
  const initialElo = 1000;
  last.clear();
  for (const id of verifiedPlayers) last.set(id, initialElo);
  let low: number | undefined;
  let high = verifiedPlayers.has(ctx.playerId) ? initialElo : undefined;
  for (const game of ctx.games) {
    const status = eligible.get(game.id);
    const checkpoint = histories.get(game.id);
    if (
      status === "rated" &&
      game.gameParticipations.every(
        (p) => last.has(p.playerId) && verifiedPlayers.has(p.playerId)
      )
    ) {
      const mean = (team: Team) => {
        const players = game.gameParticipations.filter((p) => p.team === team);
        return (
          players.reduce((sum, p) => sum + last.get(p.playerId)!, 0) /
          players.length
        );
      };
      const red = mean(Team.RED),
        blue = mean(Team.BLUE);
      const target = game.gameParticipations.find(
        (p) => p.playerId === ctx.playerId
      );
      if (target) {
        const disadvantage = target.team === Team.RED ? blue - red : red - blue;
        matchRatings.set(game.id, {
          gap: Math.abs(disadvantage),
          underdog: disadvantage >= thresholds.underdogEloGap,
          balanced: Math.abs(disadvantage) < thresholds.closeGameEloGap,
        });
      }
    }
    for (const p of game.gameParticipations) {
      if (status === "unknown") {
        last.delete(p.playerId);
        if (p.playerId === ctx.playerId) {
          low = undefined;
          high = undefined;
        }
      } else if (status === "rated") {
        const elo = checkpoint!.get(p.playerId)!.elo;
        last.set(p.playerId, elo);
        if (p.playerId === ctx.playerId && verifiedPlayers.has(p.playerId)) {
          if (low !== undefined && elo - low > recovery.high - recovery.low) {
            recovery.low = low;
            recovery.high = elo;
          }
          if (
            elo <= thresholds.recoveryEloThreshold ||
            (high !== undefined && high - elo >= thresholds.underdogEloGap)
          )
            low = Math.min(low ?? elo, elo);
          high = Math.max(high ?? elo, elo);
        }
      }
    }
  }
  return { matchRatings, verifiedPlayers, recovery, ratedGames };
}

export function ratingInsights(
  ctx: WrappedContext,
  ratings: ReturnType<typeof verifiedRatings>
): Insight[] {
  const cards: Insight[] = [];
  const rows = ctx.rows.filter((r) => ratings.matchRatings.has(r.game.id));
  const underdogs = rows.filter(
    (r) => ratings.matchRatings.get(r.game.id)!.underdog
  );
  const upset = underdogs
    .filter((r) => r.won)
    .sort(
      (a, b) =>
        ratings.matchRatings.get(b.game.id)!.gap -
          ratings.matchRatings.get(a.game.id)!.gap ||
        a.game.id.localeCompare(b.game.id)
    )[0];
  if (upset)
    cards.push(
      insight(
        "upset",
        "Upset Artist",
        `Won${knownMap(upset.game.settings?.map) ? " on " + pretty(upset.game.settings!.map!) : ""} against a team averaging ${Math.round(ratings.matchRatings.get(upset.game.id)!.gap)} more Elo.`,
        "Journey",
        95,
        underdogs.length,
        "upsets"
      )
    );
  if (wins(underdogs) >= 3)
    cards.push(
      insight(
        "underdog",
        "Underdog Run",
        `${record(underdogs.length, wins(underdogs))} in verified games with an average Elo disadvantage of at least ${thresholds.underdogEloGap}.`,
        "Journey",
        98,
        underdogs.length,
        "upsets",
        { identity: "🐺 The Underdog" }
      )
    );
  const balanced = rows.filter(
    (r) => ratings.matchRatings.get(r.game.id)!.balanced
  );
  if (balanced.length >= 4 && wins(balanced) / balanced.length >= 0.75)
    cards.push(
      insight(
        "balanced",
        "Balanced Battle",
        `${record(balanced.length, wins(balanced))} when pre-game team averages differed by less than ${thresholds.closeGameEloGap} Elo.`,
        "Journey",
        78,
        balanced.length
      )
    );
  const captains = underdogs.filter((r) => r.gp.captain === true);
  if (wins(captains) >= 1)
    cards.push(
      insight(
        "upset-captain",
        "Upset Captain",
        `${record(captains.length, wins(captains))} as captain of a verified Elo underdog.`,
        "Achievements",
        89,
        captains.length,
        "upsets"
      )
    );
  const { low, high } = ratings.recovery;
  if (high - low >= 50)
    cards.push(
      insight(
        "recovery",
        "Mountain Climber",
        `Climbed from a recorded ${low} Elo to a later ${high} (+${high - low}).`,
        "Journey",
        94,
        ctx.rows.length,
        "recovery",
        { identity: "🔥 The Comeback Kid" }
      )
    );
  const doubles = ctx.rows.filter(
    (r) => r.game.doubleElo === true && ratings.ratedGames.has(r.game.id)
  );
  if (wins(doubles) > 0)
    cards.push(
      insight(
        "double",
        "Double Trouble",
        `${record(doubles.length, wins(doubles))} in verified rated double-Elo games.`,
        "Achievements",
        79,
        doubles.length
      )
    );
  return cards;
}
