import {
  insight,
  Insight,
  record,
  WRAPPED_POLICY as policy,
  WrappedContext,
} from "./wrappedContext";

type Pair = { id: string; games: number; won: number };
function add(map: Map<string, Pair>, id: string, won: boolean) {
  const row = map.get(id) ?? { id, games: 0, won: 0 };
  row.games++;
  row.won += Number(won);
  map.set(id, row);
}
const frequent = (a: Pair, b: Pair) =>
  b.games - a.games || a.id.localeCompare(b.id);
const best = (a: Pair, b: Pair) =>
  b.won / b.games - a.won / a.games || frequent(a, b);
const worst = (a: Pair, b: Pair) =>
  a.won / a.games - b.won / b.games || frequent(a, b);

export function relationshipInsights(ctx: WrappedContext): Insight[] {
  const teammates = new Map<string, Pair>(),
    opponents = new Map<string, Pair>();
  const captains = new Map<string, Pair>(),
    enemyCaptains = new Map<string, Pair>();
  const trios = new Map<string, Pair & { ids: string[] }>();
  for (const { game, gp, won } of ctx.rows) {
    const allies: string[] = [];
    for (const p of game.gameParticipations) {
      if (p.playerId === ctx.playerId) continue;
      const same = p.team === gp.team;
      add(same ? teammates : opponents, p.playerId, won);
      if (same) allies.push(p.playerId);
      if (p.captain === true)
        add(same ? captains : enemyCaptains, p.playerId, won);
    }
    allies.sort();
    for (let i = 0; i < allies.length; i++)
      for (let j = i + 1; j < allies.length; j++) {
        const ids = [allies[i], allies[j]],
          id = JSON.stringify(ids);
        const row = trios.get(id) ?? { id, ids, games: 0, won: 0 };
        row.games++;
        row.won += Number(won);
        trios.set(id, row);
      }
  }
  const cards: Insight[] = [];
  const team = [...teammates.values()],
    enemy = [...opponents.values()];
  function card(
    row: Pair | undefined,
    id: string,
    label: string,
    score: number,
    suffix: string,
    negative = false
  ) {
    if (!row) return;
    cards.push(
      insight(
        id,
        label,
        `**${ctx.name(row.id)}** · ${row.games} games ${suffix} · ${record(row.games, row.won)}`,
        "People",
        score,
        row.games,
        `person:${row.id}`,
        { negative }
      )
    );
  }
  card(
    team.filter((r) => r.games >= policy.frequent).sort(frequent)[0],
    "partner",
    "Partner in Crime",
    76,
    "together"
  );
  card(
    team
      .filter(
        (r) =>
          r.games >= policy.relationship && r.won / r.games >= policy.strongRate
      )
      .sort(best)[0],
    "duo",
    "Best Duo",
    90,
    "together"
  );
  card(
    team
      .filter(
        (r) =>
          r.games >= policy.relationship && r.won / r.games <= policy.weakRate
      )
      .sort(worst)[0],
    "cursed-duo",
    "Cursed Duo",
    65,
    "together",
    true
  );
  card(
    enemy.filter((r) => r.games >= policy.frequent).sort(frequent)[0],
    "opponent",
    "Across Enemy Lines",
    68,
    "against"
  );
  card(
    enemy
      .filter(
        (r) =>
          r.games >= policy.relationship && r.won / r.games >= policy.strongRate
      )
      .sort(best)[0],
    "favourite",
    "Favourite Matchup",
    85,
    "against"
  );
  card(
    enemy
      .filter(
        (r) =>
          r.games >= policy.relationship && r.won / r.games <= policy.weakRate
      )
      .sort(worst)[0],
    "nemesis",
    "Nemesis",
    77,
    "against",
    true
  );
  card(
    enemy
      .filter((r) => r.games >= policy.relationship && !teammates.has(r.id))
      .sort(frequent)[0],
    "opposite",
    "Always Opposite",
    72,
    "against (never teammates)"
  );
  const betrayal = team
    .filter((r) => r.games >= 2 && (opponents.get(r.id)?.games ?? 0) >= 2)
    .sort(
      (a, b) =>
        Math.min(b.games, opponents.get(b.id)!.games) -
          Math.min(a.games, opponents.get(a.id)!.games) || frequent(a, b)
    )[0];
  if (betrayal)
    cards.push(
      insight(
        "betrayal",
        "Betrayal Arc",
        `**${ctx.name(betrayal.id)}** · ${betrayal.games} together, ${opponents.get(betrayal.id)!.games} against.`,
        "People",
        78,
        betrayal.games + opponents.get(betrayal.id)!.games,
        `person:${betrayal.id}`
      )
    );
  const trio = [...trios.values()]
    .filter(
      (r) =>
        r.games >= policy.relationship && r.won / r.games >= policy.strongRate
    )
    .sort(best)[0];
  if (trio)
    cards.push(
      insight(
        "trio",
        "Dream Team",
        `You + ${trio.ids.map(ctx.name).join(" + ")} · ${trio.games} games · ${record(trio.games, trio.won)}`,
        "People",
        91,
        trio.games,
        "trio"
      )
    );
  card(
    [...captains.values()]
      .filter((r) => r.games >= policy.frequent)
      .sort(frequent)[0],
    "lieutenant",
    "Trusted Lieutenant",
    71,
    "alongside their captaincy"
  );
  card(
    [...enemyCaptains.values()]
      .filter(
        (r) =>
          r.games >= policy.relationship && r.won / r.games >= policy.strongRate
      )
      .sort(best)[0],
    "enemy-captain",
    "Captain's Nemesis",
    80,
    "against their captaincy"
  );
  if (team.length)
    cards.push(
      insight(
        "faces",
        "Familiar Faces",
        `${team.length} unique teammates.`,
        "People",
        58,
        ctx.rows.length,
        "social"
      )
    );
  const allPlayers = new Set(
    ctx.games.flatMap((g) => g.gameParticipations.map((p) => p.playerId))
  );
  if (
    ctx.rows.length >= 5 &&
    team.length >= 10 &&
    team.length / (allPlayers.size - 1) >= 0.65
  )
    cards.push(
      insight(
        "social",
        "Social Butterfly",
        `Shared a team with ${team.length} of ${allPlayers.size - 1} other saved season players.`,
        "People",
        87,
        ctx.rows.length,
        "social",
        { identity: "🧩 The Social Butterfly" }
      )
    );
  return cards;
}
