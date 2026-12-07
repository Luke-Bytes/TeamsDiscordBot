import {
  Insight,
  insight,
  rate,
  record,
  wins,
  WrappedContext,
  WRAPPED_POLICY as policy,
} from "./wrappedContext";

export function draftInsights(ctx: WrappedContext): Insight[] {
  const valid = ctx.rows.flatMap((row) => {
    if (
      !["DRAFT", "SNAKE_DRAFT"].includes(row.game.type ?? "") ||
      row.gp.captain !== false
    )
      return [];
    // Only complete within-team slots are comparable. A replacement can inherit
    // a slot, so these describe recorded positions, not individual pick actions.
    for (const team of ["RED", "BLUE"]) {
      const members = row.game.gameParticipations.filter(
        (p) => p.team === team
      );
      const captains = members.filter((p) => p.captain === true);
      if (captains.length !== 1 || captains[0].draftSlotPlacement != null)
        return [];
      const slots = members
        .filter((p) => p.captain === false)
        .map((p) => p.draftSlotPlacement)
        .sort((a, b) => (a ?? 0) - (b ?? 0));
      if (
        slots.length !== members.length - 1 ||
        slots.some((s, i) => s !== i + 1)
      )
        return [];
    }
    const size = row.game.gameParticipations.filter(
      (p) => p.team === row.gp.team && p.captain === false
    ).length;
    const slot = row.gp.draftSlotPlacement;
    if (size < 2 || typeof slot !== "number") return [];
    return [{ ...row, slot, size, position: (slot - 1) / (size - 1) }];
  });
  const cards: Insight[] = [];
  if (valid.length < policy.draft) return cards;
  const early = valid.filter((r) => r.position <= 1 / 3),
    late = valid.filter((r) => r.position >= 2 / 3);
  const first = valid.filter((r) => r.slot === 1),
    last = valid.filter((r) => r.slot === r.size);
  if (early.length >= 3 && early.length / valid.length >= 0.6)
    cards.push(
      insight(
        "early",
        "Captain's Favourite",
        `Recorded in the early third of your team's slots in ${early.length} of ${valid.length} valid drafts.`,
        "Achievements",
        81,
        valid.length,
        "draft"
      )
    );
  if (late.length >= 3 && rate(late) >= policy.strongRate)
    cards.push(
      insight(
        "late",
        "Diamond in the Rough",
        `${record(late.length, wins(late))} from the late third of team slots (${valid.length} valid drafts).`,
        "Achievements",
        92,
        late.length,
        "draft",
        { identity: "💎 The Hidden Gem" }
      )
    );
  if (first.length >= 2)
    cards.push(
      insight(
        "first",
        "First-Pick Pressure",
        `${first.length} first slots on your own team · ${record(first.length, wins(first))} (${valid.length} valid drafts).`,
        "Achievements",
        76,
        first.length,
        "draft"
      )
    );
  if (last.length >= 2)
    cards.push(
      insight(
        "last",
        "Last-Pick Lore",
        `${last.length} final slots on your own team · ${record(last.length, wins(last))} (${valid.length} valid drafts).`,
        "Achievements",
        75,
        last.length,
        "draft"
      )
    );
  return cards;
}
