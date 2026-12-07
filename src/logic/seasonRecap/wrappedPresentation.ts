import type {
  PersonalWrappedField,
  PersonalWrappedPage,
} from "./PersonalSeasonWrapped";
import { Insight, Page } from "./wrappedContext";

const pageOrder: Page[] = ["People", "Journey", "Maps", "Achievements"];
const score = (card: Insight) =>
  card.score + Math.min(10, Math.log2(1 + card.sample) * 3);
const compare = (a: Insight, b: Insight) =>
  score(b) - score(a) || a.id.localeCompare(b.id);
const render = (card: Insight) => `**${card.label}**\n${card.line}`;
const bounded = (cards: Insight[], limit = 1000) => {
  const lines: string[] = [];
  for (const card of cards) {
    const next = render(card);
    if ([...lines, next].join("\n\n").length > limit) continue;
    lines.push(next);
  }
  return lines.join("\n\n");
};

export function buildWrappedPresentation(cards: Insight[], games: number) {
  const sorted = [...cards].sort(compare);
  const identityCard = sorted.find((c) => c.identity);
  const identity = identityCard?.identity ?? "🎮 The Season Regular";
  const fields: PersonalWrappedField[] = [
    {
      name: "✨ Season Vibe",
      value: `**${identity}**\n${identityCard?.line ?? `You showed up for ${games} saved game${games === 1 ? "" : "s"}.`}`,
    },
  ];
  const selected: Insight[] = [];
  const groups = new Set(identityCard ? [identityCard.group] : []);
  const counts = new Map<Page, number>();
  if (identityCard) counts.set(identityCard.page, 1);
  // First pass: reserve room for each available family. Then fill by strength,
  // with capped sample influence, one per overlapping group and one negative.
  function add(card: Insight) {
    if (
      selected.length >= 6 ||
      groups.has(card.group) ||
      (counts.get(card.page) ?? 0) >= 3 ||
      (card.negative && selected.some((c) => c.negative))
    )
      return false;
    selected.push(card);
    groups.add(card.group);
    counts.set(card.page, (counts.get(card.page) ?? 0) + 1);
    return true;
  }
  for (const page of pageOrder) {
    if (counts.has(page)) continue;
    const candidate = sorted.find(
      (c) => c.page === page && !c.negative && !groups.has(c.group)
    );
    if (candidate) add(candidate);
  }
  for (const card of sorted) add(card);
  const sections: [string, Insight[]][] = [
    ["🤝 People Lore", selected.filter((c) => c.page === "People")],
    ["🎬 Signature Moment", selected.filter((c) => c.page === "Journey")],
    [
      "💫 Special Mentions",
      selected.filter((c) => c.page === "Maps" || c.page === "Achievements"),
    ],
  ];
  for (const [name, items] of sections) {
    const value = bounded(items);
    if (value) fields.push({ name, value });
  }
  const pages: PersonalWrappedPage[] = pageOrder.flatMap((name) => {
    const candidates = sorted.filter((c) => c.page === name);
    if (!candidates.length) return [];
    // Each card is independently bounded; 13 short cards fit the aggregate
    // embed budget. Stop at 5,000 characters, preserving complete cards.
    const fields: PersonalWrappedField[] = [];
    let chars = 0;
    for (const card of candidates) {
      const length = card.label.length + card.line.length;
      if (
        card.line.length > 1024 ||
        chars + length > 4800 ||
        fields.length >= 20
      )
        continue;
      fields.push({ name: card.label, value: card.line });
      chars += length;
    }
    return [{ name, fields }];
  });
  return { identity, fields, pages };
}
