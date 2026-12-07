import modifierConfig from "../../../modifiers-config.json";
import {
  scenarioMetadata,
  upcomingScenarioMetadata,
} from "../scenarios/ScenarioMetadata";
import { pretty } from "./formatting";
import {
  insight,
  Insight,
  knownMap,
  percent,
  PersonalRow,
  rate,
  record,
  wins,
  WrappedContext,
  WRAPPED_POLICY as policy,
} from "./wrappedContext";

const modifierNames = new Set(
  modifierConfig.categories.flatMap((c) =>
    c.modifiers.slice(1).map((m) => JSON.stringify([c.name, m.name]))
  )
);
const scenarioIds = new Set([
  ...Object.keys(scenarioMetadata),
  ...Object.keys(upcomingScenarioMetadata),
]);
export function varietyInsights(ctx: WrappedContext): Insight[] {
  const cards: Insight[] = [];
  const maps = new Map<string, PersonalRow[]>(),
    mods = new Map<string, number>(),
    scenarios = new Set<string>();
  let modified = 0;
  for (const row of ctx.rows) {
    const map = row.game.settings?.map;
    if (knownMap(map)) {
      const list = maps.get(map) ?? [];
      list.push(row);
      maps.set(map, list);
    }
    const unique = new Set(
      (Array.isArray(row.game.settings?.modifiers)
        ? row.game.settings!.modifiers
        : []
      )
        ?.filter(
          (m) => m && modifierNames.has(JSON.stringify([m.category, m.name]))
        )
        .map((m) => JSON.stringify([m.category, m.name]))
    );
    if (unique.size) modified++;
    for (const m of unique) mods.set(m, (mods.get(m) ?? 0) + 1);
    if (row.game.scenarioId && scenarioIds.has(row.game.scenarioId))
      scenarios.add(row.game.scenarioId);
  }
  const entries = [...maps].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
  );
  const known = entries.reduce((n, [, r]) => n + r.length, 0),
    wonMaps = entries.filter(([, r]) => wins(r) > 0).length;
  if (maps.size)
    cards.push(
      insight(
        "maps",
        "World Traveller",
        `${maps.size} distinct known maps across ${known} games with known maps.`,
        "Maps",
        65,
        known,
        "map-variety"
      )
    );
  if (wonMaps >= 3)
    cards.push(
      insight(
        "map-wins",
        "Versatile Victor",
        `Won on ${wonMaps} different known maps.`,
        "Maps",
        80,
        known,
        "map-variety",
        { identity: wonMaps >= 5 ? "🗺️ The Explorer" : undefined }
      )
    );
  if (entries.length) {
    const [map, r] = entries[0];
    cards.push(
      insight(
        "home",
        "Home Turf",
        `${pretty(map)} · ${r.length} of ${known} games with known maps · ${record(r.length, wins(r))}.`,
        "Maps",
        70,
        r.length,
        `map:${map}`
      )
    );
    if (known >= 5 && r.length / known >= 0.6)
      cards.push(
        insight(
          "habit",
          "Creature of Habit",
          `${pretty(map)} featured in ${percent(r.length / known)} of ${known} games with known maps.`,
          "Maps",
          74,
          known,
          `map:${map}`
        )
      );
  }
  const valid = entries.filter(([, r]) => r.length >= policy.map);
  const best = [...valid]
    .filter(([, r]) => rate(r) >= policy.strongRate)
    .sort(
      (a, b) =>
        rate(b[1]) - rate(a[1]) ||
        b[1].length - a[1].length ||
        a[0].localeCompare(b[0])
    )[0];
  const worst = [...valid]
    .filter(([, r]) => rate(r) <= policy.weakRate)
    .sort(
      (a, b) =>
        rate(a[1]) - rate(b[1]) ||
        b[1].length - a[1].length ||
        a[0].localeCompare(b[0])
    )[0];
  for (const [entry, id, label, negative] of [
    [best, "map-master", "Map Master", false],
    [worst, "cursed-map", "Cursed Map", true],
  ] as const) {
    if (entry)
      cards.push(
        insight(
          id,
          label,
          `${pretty(entry[0])} · ${record(entry[1].length, wins(entry[1]))} across ${entry[1].length} games.`,
          "Maps",
          negative ? 62 : 85,
          entry[1].length,
          `map:${entry[0]}`,
          { negative }
        )
      );
  }
  const mod = [...mods].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
  )[0];
  if (mod && mod[1] >= 2) {
    const [category, name] = JSON.parse(mod[0]) as string[];
    cards.push(
      insight(
        "modifier",
        "Modifier Magnet",
        `${category}: ${name} appeared in ${mod[1]} recorded games.`,
        "Maps",
        72,
        mod[1],
        "modifiers"
      )
    );
  }
  if (modified >= 3)
    cards.push(
      insight(
        "chaos",
        "Chaos Enjoyer",
        `${modified} games with recorded, recognised non-default modifiers.`,
        "Maps",
        76,
        modified,
        "modifiers"
      )
    );
  if (scenarios.size)
    cards.push(
      insight(
        "scenario",
        "Scenario Explorer",
        `${scenarios.size} distinct recognised public scenarios played.`,
        "Maps",
        84,
        scenarios.size,
        "scenario",
        { identity: scenarios.size >= 3 ? "🎲 The Wildcard" : undefined }
      )
    );
  return cards;
}
