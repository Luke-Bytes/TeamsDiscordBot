import { Team } from "@prisma/client";
import {
  insight,
  Insight,
  PersonalRow,
  rate,
  record,
  wins,
  WrappedContext,
  WRAPPED_POLICY as policy,
} from "./wrappedContext";

export function longestRun(
  rows: PersonalRow[],
  predicate: (row: PersonalRow) => boolean
) {
  let best = 0,
    current = 0;
  for (const row of rows) {
    current = predicate(row) ? current + 1 : 0;
    best = Math.max(best, current);
  }
  return best;
}
// Compare streaks only among players with similar exposure and at least five
// personal games. Ties are not counted as weaker; small cohorts get no bonus.
export function streakRarityBonus(ctx: WrappedContext, streak: number) {
  if (!ctx.ordered || !ctx.complete || ctx.rows.length < policy.form) return 0;
  const players = new Map<
    string,
    { games: number; run: number; best: number }
  >();
  for (const game of ctx.games)
    for (const p of game.gameParticipations) {
      const row = players.get(p.playerId) ?? { games: 0, run: 0, best: 0 };
      row.games++;
      row.run = p.team === game.winner ? row.run + 1 : 0;
      row.best = Math.max(row.best, row.run);
      players.set(p.playerId, row);
    }
  const eligible = [...players.values()].filter(
    (p) =>
      p.games >= Math.max(policy.form, ctx.rows.length / 2) &&
      p.games <= ctx.rows.length * 2
  );
  return eligible.length >= 10
    ? (10 * eligible.filter((p) => p.best < streak).length) / eligible.length
    : 0;
}

export function journeyInsights(ctx: WrappedContext): Insight[] {
  const { rows } = ctx,
    cards: Insight[] = [];
  if (ctx.personalOrdered && ctx.personalComplete) {
    const streak = longestRun(rows, (r) => r.won);
    if (streak >= 3)
      cards.push(
        insight(
          "streak",
          "Streak Mode",
          `${streak} consecutive personal wins.`,
          "Journey",
          82 + Math.min(streak, 10) + streakRarityBonus(ctx, streak),
          streak,
          "form",
          { identity: streak >= 5 ? "⚡ The Momentum Builder" : undefined }
        )
      );
    let losses = 0,
      run = 0,
      priorLosses = 0,
      best = 0,
      bestLosses = 0,
      without = 0,
      longest = 0;
    for (const row of rows) {
      if (row.won) {
        if (!run) priorLosses = losses;
        losses = 0;
        run++;
        if (priorLosses >= 2 && run > best) {
          best = run;
          bestLosses = priorLosses;
        }
      } else {
        losses++;
        run = 0;
      }
      without = losses >= 2 ? 1 : without + 1;
      longest = Math.max(longest, without);
    }
    if (best >= 3)
      cards.push(
        insight(
          "comeback",
          "Comeback Kid",
          `${best} consecutive wins immediately after ${bestLosses} losses.`,
          "Journey",
          96,
          best + bestLosses,
          "form",
          { identity: "🔥 The Comeback Kid" }
        )
      );
    if (longest >= 8)
      cards.push(
        insight(
          "consistency",
          "Consistency King",
          `${longest} personal games without back-to-back losses.`,
          "Journey",
          77,
          longest,
          "form"
        )
      );
    if (rows.length >= policy.form) {
      let peak = 0;
      for (let i = 0; i <= rows.length - 5; i++)
        peak = Math.max(peak, wins(rows.slice(i, i + 5)));
      if (peak >= 4)
        cards.push(
          insight(
            "peak",
            "Peak Form",
            `Best five-game stretch: ${record(5, peak)}.`,
            "Journey",
            80,
            5,
            "form"
          )
        );
      const final = rows.slice(-5);
      if (wins(final) >= 4)
        cards.push(
          insight(
            "finish",
            "Hot Finisher",
            `Final five personal games: ${record(5, wins(final))}.`,
            "Journey",
            84,
            5,
            "form"
          )
        );
    }
    const mid = Math.floor(rows.length / 2),
      first = rows.slice(0, mid),
      second = rows.slice(mid);
    if (
      first.length >= 5 &&
      second.length >= 5 &&
      rate(second) - rate(first) >= policy.improvement
    )
      cards.push(
        insight(
          "surge",
          "Second-Half Surge",
          `First ${first.length} personal games: ${record(first.length, wins(first))}; last ${second.length}: ${record(second.length, wins(second))}.`,
          "Journey",
          87,
          rows.length,
          "form"
        )
      );
    // A turning point is two adjacent, non-overlapping five-game windows.
    let turning: { i: number; before: number; after: number } | undefined;
    for (let i = 5; i <= rows.length - 5; i++) {
      const before = wins(rows.slice(i - 5, i)),
        after = wins(rows.slice(i, i + 5));
      if (
        after - before >= 3 &&
        after >= 4 &&
        (!turning || after - before > turning.after - turning.before)
      )
        turning = { i, before, after };
    }
    if (turning)
      cards.push(
        insight(
          "turning",
          "Turning Point",
          `Around personal game ${turning.i + 1}: ${record(5, turning.before)} followed by ${record(5, turning.after)}.`,
          "Journey",
          92,
          10,
          "form"
        )
      );
  }
  const red = rows.filter((r) => r.gp.team === Team.RED),
    blue = rows.filter((r) => r.gp.team === Team.BLUE);
  for (const [team, group, label] of [
    ["red", red, "Red at Heart"],
    ["blue", blue, "Blue Blooded"],
  ] as const)
    if (rows.length >= 5 && group.length / rows.length >= 0.8)
      cards.push(
        insight(
          team,
          label,
          `${group.length} of ${rows.length} games on ${team.toUpperCase()}.`,
          "Journey",
          68,
          rows.length,
          "colour"
        )
      );
  if (
    red.length >= 5 &&
    blue.length >= 5 &&
    Math.abs(rate(red) - rate(blue)) >= 0.3
  )
    cards.push(
      insight(
        "colour",
        "Colour Advantage",
        `RED: ${record(red.length, wins(red))}; BLUE: ${record(blue.length, wins(blue))}.`,
        "Journey",
        76,
        rows.length,
        "colour"
      )
    );
  if (rows.length >= 10 && Math.abs(rate(rows) - 0.5) <= 0.05)
    cards.push(
      insight(
        "coin",
        "The Coin Flip",
        `${record(rows.length, wins(rows))}. Impeccably balanced.`,
        "Journey",
        74,
        rows.length
      )
    );
  return cards;
}
