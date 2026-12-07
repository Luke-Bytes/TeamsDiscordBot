import { pretty } from "./formatting";
import {
  insight,
  Insight,
  knownMap,
  percent,
  rate,
  record,
  validDate,
  wins,
  WrappedContext,
  WRAPPED_POLICY as policy,
} from "./wrappedContext";

export function achievementInsights(ctx: WrappedContext): Insight[] {
  const { rows, games } = ctx,
    cards: Insight[] = [];
  const mvps = rows.filter((r) => r.gp.mvp === true),
    captains = rows.filter((r) => r.gp.captain === true);
  if (mvps.length) {
    cards.push(
      insight(
        "mvp",
        "Teammates' Pick",
        `${mvps.length} recorded MVP awards across ${rows.length} saved games.`,
        "Achievements",
        89,
        mvps.length,
        "mvp",
        {
          identity:
            mvps.length >= 3 && mvps.length / rows.length >= 0.2
              ? "🌟 The People's Champion"
              : undefined,
        }
      )
    );
    const moment = mvps.find((r) => knownMap(r.game.settings?.map)) ?? mvps[0];
    if (knownMap(moment.game.settings?.map))
      cards.push(
        insight(
          "mvp-moment",
          "MVP Spotlight",
          `Recorded MVP on ${pretty(moment.game.settings!.map!)}${validDate(moment.game.startTime) ? " · " + moment.game.startTime.toISOString().slice(0, 10) : ""}.`,
          "Achievements",
          78,
          1,
          "mvp"
        )
      );
    if (ctx.personalOrdered && ctx.personalComplete && rows.length >= 5) {
      let peak = 0;
      for (let i = 0; i <= rows.length - 5; i++)
        peak = Math.max(
          peak,
          rows.slice(i, i + 5).filter((r) => r.gp.mvp === true).length
        );
      if (peak >= 3)
        cards.push(
          insight(
            "mvp-machine",
            "MVP Machine",
            `${peak} recorded MVP awards in one five-game stretch.`,
            "Achievements",
            93,
            5,
            "mvp",
            { identity: "🌟 The People's Champion" }
          )
        );
    }
  }
  if (captains.length) {
    cards.push(
      insight(
        "captain",
        "Captain Chapter",
        `${captains.length} recorded captain games · ${record(captains.length, wins(captains))}.`,
        "Achievements",
        80,
        captains.length,
        "captain",
        {
          identity:
            captains.length >= policy.captain &&
            rate(captains) >= policy.strongRate
              ? "👑 The Commander"
              : undefined,
        }
      )
    );
    const lead = captains.filter((r) => r.won && r.gp.mvp === true);
    if (lead.length)
      cards.push(
        insight(
          "lead",
          "Leading by Example",
          `${lead.length} wins as captain and recorded MVP.`,
          "Achievements",
          88,
          lead.length,
          "captain"
        )
      );
  }
  const covered = rows.filter(
    (r) =>
      r.game.ballotCoverage === true && typeof r.gp.votedForAMVP === "boolean"
  );
  const ballots = covered.filter((r) => r.gp.votedForAMVP === true).length;
  if (covered.length >= 5 && ballots / covered.length >= 0.6)
    cards.push(
      insight(
        "ballot",
        "Ballot Regular",
        `Recorded MVP ballots in ${ballots} of ${covered.length} games with verified ballot coverage.`,
        "Achievements",
        70,
        covered.length
      )
    );
  if (ctx.complete && games.length >= 3)
    cards.push(
      insight(
        "regular",
        "Community Regular",
        `${rows.length} of ${games.length} valid saved season games (${percent(rows.length / games.length)}).`,
        "Achievements",
        74,
        rows.length,
        "attendance",
        {
          identity:
            games.length >= 10 && rows.length / games.length >= 0.8
              ? "🛡️ The Loyal Regular"
              : undefined,
        }
      )
    );
  if (ctx.ordered && ctx.complete) {
    if (rows[0]?.index === 0)
      cards.push(
        insight(
          "day-one",
          "Day One",
          "Played the opening saved game of the season.",
          "Achievements",
          66,
          1,
          "attendance"
        )
      );
    if (rows.at(-1)?.index === games.length - 1)
      cards.push(
        insight(
          "last-day",
          "Until the End",
          "Played the final saved game of the season.",
          "Achievements",
          66,
          1,
          "attendance"
        )
      );
    let run = 0,
      best = 0,
      last = -2;
    for (const row of rows) {
      run = row.index === last + 1 ? run + 1 : 1;
      best = Math.max(best, run);
      last = row.index;
    }
    if (best >= 4)
      cards.push(
        insight(
          "never-miss",
          "Never Misses",
          `${best} consecutive saved community games played.`,
          "Achievements",
          79,
          best,
          "attendance"
        )
      );
  }
  const dated = rows.filter((r) => validDate(r.game.startTime));
  const weekend = dated.filter((r) =>
    [0, 6].includes(r.game.startTime.getUTCDay())
  ).length;
  if (dated.length >= 5 && weekend / dated.length >= 0.7)
    cards.push(
      insight(
        "weekend",
        "Weekend Warrior",
        `${weekend} of ${dated.length} games with known start dates fell on Saturday or Sunday (UTC).`,
        "Achievements",
        68,
        dated.length
      )
    );
  return cards;
}
