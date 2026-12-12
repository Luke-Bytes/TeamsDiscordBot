import { RankArgs, RankMetric, validRankArgs } from "./StatisticalRankings";

// Explicit objective metrics only. General draft/skill questions use the shortlist.
const METRICS: Array<[RankMetric, RegExp]> = [
  ["captain_win_rate", /^captain(?:s|'s)? win[ -]?rates?$/i],
  [
    "captain_games",
    /^(?:captain(?:s|'s)? (?:games|appearances)|games (?:played )?as captain|games captained)$/i,
  ],
  ["captain_wins", /^(?:captain(?:s|'s)? wins?|wins? as captain)$/i],
  ["captain_losses", /^(?:captain(?:s|'s)? losses|losses as captain)$/i],
  ["win_rate", /^(?:win[ -]?rates?|winning percentage)$/i],
  ["mvps", /^(?:mvps?|mvp (?:awards|count))$/i],
  ["winning_streak", /^(?:winning|win) streaks?$/i],
  ["losing_streak", /^losing streaks?$/i],
  ["games", /^(?:games(?: played)?|matches played)$/i],
  ["wins", /^wins?$/i],
  ["losses", /^losses$/i],
  ["elo", /^elo$/i],
];
const metricFor = (phrase: string) =>
  METRICS.find(([, pattern]) => pattern.test(phrase))?.[0];

const LIVE =
  /\b(?:currently registered|current (?:game|roster|draft)|this (?:game|match)|registered players|on (?:my|our|the red|the blue) team|scenario)\b/i;
export function isMetricRanking(question: string): boolean {
  return (
    !LIVE.test(question) &&
    !/^(?:why|what is a|how (?:do|does|is)\b.{0,80}\b(?:work|calculated?))\b/i.test(
      question
    ) &&
    !/\b(?:draft|pick|choose|recommend)\b/i.test(question) &&
    (/\b(?:top|bottom|most|least|highest|lowest|longest|rank|ranking|position|leaderboards?|leaders?|how many players|above|below)\b/i.test(
      question
    ) ||
      /\bwhere\b.{0,60}\b(?:ranked|sit)\b/i.test(question)) &&
    /\b(?:win[ -]?rates?|winning percentage|mvps?|captain(?:s|'s)? (?:wins?|losses|games|appearances)|captained|wins?|losses|streaks?|elo|games played|(?:most|by|for) games)\b/i.test(
      question
    )
  );
}

export function legacySelfWinRateQuestion(question: string): boolean {
  return /^where am i on the leaderboard (?:considering|by|for) win[ -]?rate(?: (?:in )?(?:season \d{1,4}|this season|current season))?\??$/i.test(
    question.trim()
  );
}

/** Anchored grammar for common factual requests; complex questions go to tools via the model. */
export function automaticRanking(question: string): RankArgs | undefined {
  if (!isMetricRanking(question) || legacySelfWinRateQuestion(question))
    return undefined;
  let q = question.trim().replace(/\?$/, "").replace(/\s+/g, " ");
  const options: Omit<RankArgs, "metric"> = {};
  // Extract only complete suffixes. Unknown restrictions stay in the core and
  // prevent an automatic answer rather than silently changing the population.
  for (let i = 0; i < 5; i++) {
    const filter =
      /(?: (?:with|among players with|and))? (at least|minimum|fewer than|less than|under|more than|over|at most|maximum) (\d+) (captain )?games?$/i.exec(
        q
      );
    if (filter) {
      const phrase = filter[1].toLowerCase(),
        n = Number(filter[2]),
        cap = !!filter[3];
      const min = /^(at least|minimum|more than|over)$/.test(phrase);
      const key = min
        ? cap
          ? "minCaptainGames"
          : "minGames"
        : cap
          ? "maxCaptainGames"
          : "maxGames";
      const value =
        n +
        (/^(more than|over)$/.test(phrase)
          ? 1
          : /^(fewer than|less than|under)$/.test(phrase)
            ? -1
            : 0);
      options[key] =
        options[key] === undefined
          ? value
          : min
            ? Math.max(options[key]!, value)
            : Math.min(options[key]!, value);
      q = q.slice(0, filter.index);
      continue;
    }
    const season = / (?:in )?season (\d{1,4})$/i.exec(q);
    const scope =
      / (?:in )?(this season|current season|last season|previous season|career|all[- ]time|lifetime|ever|across all seasons|of all time)$/i.exec(
        q
      );
    const type = / (?:in|across) (ranked|relaxed) seasons$/i.exec(q);
    if (
      ((season || scope) && options.scope !== undefined) ||
      (type && options.seasonType !== undefined)
    )
      return undefined;
    if (season) {
      options.scope = "season";
      options.season = Number(season[1]);
      q = q.slice(0, season.index);
    } else if (scope) {
      options.scope = /^(this|current)/i.test(scope[1])
        ? "current"
        : /^(last|previous)/i.test(scope[1])
          ? "previous"
          : "career";
      q = q.slice(0, scope.index);
    } else if (type) {
      options.seasonType = type[1].toLowerCase() as "ranked" | "relaxed";
      q = q.slice(0, type.index);
    } else break;
  }
  let metric: RankMetric | undefined;
  const top =
    /^(top|bottom)(?: (\d+))?(?: (players|captains))?(?: by| at| for)? (.+)$/i.exec(
      q
    );
  const leader =
    /^(?:who (?:has|had) (?:the )?)?(most|least|highest|lowest|longest) (.+)$/i.exec(
      q
    );
  const named =
    /^(?:where (?:does|is) ([a-z0-9_]{3,16}) (?:rank(?:ed)?|sit)|what position is ([a-z0-9_]{3,16})(?: in)?) (?:for|by|at|in) (.+)$/i.exec(
      q
    );
  const self =
    /^(?:where (?:am i(?: ranked)?|do i (?:rank|sit))|what is my rank|what's my rank|am i in (?:the )?top \d+) (?:for|by|at|in) (.+)$/i.exec(
      q
    );
  const careerBoard =
    /^where am i on the (career|all[- ]time) leaderboard (?:by|for|considering) (.+)$/i.exec(
      q
    );
  if (top) {
    const captains = top[3]?.toLowerCase() === "captains";
    metric = metricFor(
      captains && /^(wins?|losses|win[ -]?rates?|games)$/i.test(top[4])
        ? "captain " + top[4]
        : top[4]
    );
    if (captains && metric && !metric.startsWith("captain_")) return undefined;
    options.direction =
      top[1].toLowerCase() === "bottom" ? "ascending" : "descending";
    if (top[2]) options.limit = Number(top[2]);
  } else if (leader) {
    metric = metricFor(leader[2]);
    options.direction = /^(least|lowest)$/i.test(leader[1])
      ? "ascending"
      : "descending";
    options.limit = 1;
  } else if (named) {
    metric = metricFor(named[3]);
    options.ign = named[1] ?? named[2];
  } else if (self || careerBoard) {
    metric = metricFor(self?.[1] ?? careerBoard![2]);
    options.self = true;
    if (careerBoard) options.scope = "career";
  } else if (/^who has (?:played|captained) (?:the )?most games$/i.test(q)) {
    metric = /captained/i.test(q) ? "captain_games" : "games";
    options.limit = 1;
  } else if (/^what(?:'s| is) my (?:captain )?win[ -]?rate ranking$/i.test(q)) {
    metric = /captain/i.test(q) ? "captain_win_rate" : "win_rate";
    options.self = true;
  }
  if (!metric) return undefined;
  const args: RankArgs = { metric, ...options };
  return validRankArgs(args) ? args : undefined;
}

/** Pre-read explicit pair/average questions, but leave interpretation to the model. */
export function automaticRankingComparison(
  question: string
): RankArgs | undefined {
  if (LIVE.test(question)) return undefined;
  const q = question.trim().replace(/\?$/, "");
  const pair =
    /^compare (my|[a-z0-9_]{3,16}) (captain record|captain win[ -]?rate|win[ -]?rate|mvps?) (?:to|with|against) ([a-z0-9_]{3,16})(?:'s)?$/i.exec(
      q
    );
  const by =
    /^compare (me|[a-z0-9_]{3,16}) (?:and|with|to|against) ([a-z0-9_]{3,16}) by (.+)$/i.exec(
      q
    );
  const average =
    /^(?:is my (captain win[ -]?rate|win[ -]?rate) (?:above|below) (?:the )?community average|how does my (captain win[ -]?rate|win[ -]?rate) compare to (?:other (?:players|captains)|the community))$/i.exec(
      q
    );
  const versus =
    /^who has (?:the )?(?:more|better|higher) (captain record|captain win[ -]?rate|win[ -]?rate|mvps?|wins?|losses?)[:,]? (me|myself|[a-z0-9_]{3,16}) (?:or|and|vs\.?|versus) (me|myself|[a-z0-9_]{3,16})$/i.exec(
      q
    );
  const phrase =
    pair?.[2] ??
    by?.[3] ??
    versus?.[1] ??
    (average ? (average[1] ?? average[2]) : undefined);
  const metric =
    phrase &&
    metricFor(
      phrase.toLowerCase() === "captain record" ? "captain win rate" : phrase
    );
  if (!metric) return undefined;
  let primary = pair?.[1] ?? by?.[1] ?? versus?.[2];
  let other = pair?.[3] ?? by?.[2] ?? versus?.[3];
  if (other && /^(me|myself)$/i.test(other))
    [primary, other] = [other, primary];
  if (other && /^(me|myself)$/i.test(other)) return undefined;
  const args: RankArgs = {
    metric,
    ...(primary && !/^(me|my|myself)$/i.test(primary)
      ? { ign: primary }
      : { self: true }),
    ...(other ? { compareIgn: other } : {}),
  };
  return validRankArgs(args) ? args : undefined;
}
