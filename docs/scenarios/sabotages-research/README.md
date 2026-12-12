# Sabotages — competitive scenario research

Status: proposal, not approved/live rules. Repository inspected 2026-12-01 in the existing dirty checkout. No production code, registry, live systems or rating data changed. Current source takes precedence over older scenario briefs. This research is not Navi player knowledge.

## Recommendation

Working and preferred name: **Sabotages**. Normal Annihilation victory only; initially unrated. Both teams have identical public arsenals and an independent controller (captain by default, may delegate). Spend four credits per 30-minute interval beginning five minutes after confirmed bot start, unused credits expire at interval end. Radio Silence (2 credits), Blackout (2), Quarantine (3, only after real-guild isolation validation). Short effects, random noncaptain targets, ten-second warning, five-minute team recovery, individual protection and no stacking. No Minecraft telemetry, earn-on-kill, drafting, votes, automatic firing, shields or extra scoring. Most players never need Discord controls.

User-suggested optional mechanic: **The Gamble** — accept one uniformly random own-team class ban for a single bonus sabotage use per match; broad eligible class pool, blind commitment, joint reveal, no stacking or repeat gamble. Proposed details in recommended design, pending approval.

Primary tension: interrupt an attack now or retain resources for later; receiving team can adapt its plan during the warning and has guaranteed recovery. Enemy cannot select a victim. Equal budgets alone cannot equalise tactical opportunity or voice dependence; limits and playtesting matter more than complex catch-up.

## Index

- [Recommended design](recommended-design.md): single proposed rules source, UX, timelines and scope.
- [Design exploration](design-exploration.md): alternatives, roles, player experience and names.
- [Balance analysis](balance-analysis.md): existing definitions, theoretical exposure, stress cases, tuning/acceptance.
- [Technical feasibility](technical-feasibility.md): source references, integration, shared engine changes, test/release gates and effort.
- [Open decisions](open-decisions.md): approval checklist and unresolved risks.

Read recommended design first, then technical feasibility and balance analysis before planning implementation. Existing Impostors release checks remain a dependency, not evidence of live voice reliability. No user approval of this scenario's numeric defaults, name or rating policy is assumed.
