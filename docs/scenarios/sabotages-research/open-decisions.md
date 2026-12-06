# Product decisions requiring approval

None of the defaults below are confirmed user decisions. The research request fixes the purpose (competitive enemy sabotage, normal win objective, research only); earlier Impostors policies are precedent, not automatically binding.

| Decision | Recommended default | Alternative / reason to revisit |
| --- | --- | --- |
| Name | Sabotages | Signal Warfare if stronger thematic identity preferred |
| Economy | 4 credits per 30m from t+5; expire, no carry | Fixed 2–3 abilities if recurring economy is confusing; 3 credits if too frequent |
| Arsenal | Radio 2/60s, Blackout 2/30s, Quarantine 3/45s (staged gate) | Two-effect pilot if isolation too risky; reconsider relative costs after playtest |
| Captain immunity | Exclude captains from all effects | Allow random selection only if team feedback strongly favours risk; no deterministic Leaderless |
| Control | Captain by default, optional one deputy, reclaim/reassign | Dedicated commander mandatory would add ceremony; shared pool risks grief |
| Warning | 10s team-chat warning, no names | Immediate surprise is more potent/frustrating; longer warning may reduce tactical agency |
| Guardrails | 5m post-restore team protection, individual once/interval plus 10m post-restore; random target and caps | Tune frequency down first if disruption excessive |
| Attendance | 8+ per team, C threshold, live roster/captain change void | More flexible substitutions add ownership and eligibility complexity |
| Failed attacks | Refund only proven zero mutation in original interval; 60s retry; partial charged; uncertainty halts both | Refund partial feels kinder but incentivises failed attempts; do not grant extra attacks |
| The Gamble (user idea) | Optional pre-match own-team random ban for one extra cheap sabotage use per match; broad pool; decisions blind until reveal | Approve inclusion in v1, voluntary core classes, bonus eligibility (any effect vs cheap only), host enforcement and void/recovery handling |
| Rating | Always unrated, even void/cancelled | Consider rated only after fairness evidence and explicit approval; not merely because budgets equal |
| Fair play | Consent via announcement; no alternative voice bypass; safety exception, no automated punishment | Verify Shotbow custom game permission extends to competitive use; clarify staff/urgent exceptions |
| Recovery | Existing manual receipt-based model, no resumption | Persist journal only if staging shows operational receipts insufficient and user approves complexity |
| Public recap | Bounded anonymous team counts/times, ordinary MVP | No separate achievements/ranking or perceived-impact scores |

Priority approval: economy + arsenal + captain protection; controller/warning; rating and fair-play/recovery policy. Numeric values provisional, not validated against Minecraft. Technical unknowns: simultaneous real REST latency, isolated channel access/return, stale voice flags on disconnect, moderation ambiguity, effectiveness of warning while in Minecraft, utility of Quarantine vs cheaper effects and actual bot start offset. These are release gates, not reasons to overdesign. If staging fails isolation, ship a two-effect pilot only with explicit approval or defer scenario. If receiving players consistently dislike even limited effects, abandon/rework rather than add counters and complexity.

No code implementation authorised by this research. Implementation agent should re-read current AGENTS.md and source, reconcile concurrent changes, write tests first and preserve ordinary match/rating paths. Do not enable registry or treat research as Navi rules until explicitly approved and validated.
