# Emergency live-game repair

`/fix-game` is an organiser-only emergency command available in production. Use normal game commands first; this is not a general administration or database editor.

## How to use

1. Run `/fix-game inspect`. It shows the current phase, team counts, consistency findings and repair commands that pass in-memory preview checks. The attached JSON retains the detailed diagnostics, roster, draft, MVP, bans and recovery data. Treat it as operational data.
2. Choose the smallest relevant repair from Discord's command picker. Each mutation requires a brief audit reason. Fixed options use dropdown choices; searchable player and class options suggest eligible values, including before typing (up to 25 at a time). Suggestions are not a guarantee of success.
3. Read the preview and verify what actually happened in Minecraft and Discord. Confirm within two minutes. Only the original organiser may confirm on the original message in the same guild. Changed game/session state, expired buttons, active operations and unresolved recovery reject the repair.
4. Inspect again after applying. Repairs do not generally reconcile Discord roles, voice channels or old messages. Do not repeat a repair merely because its response failed.

## Command reference

All paths begin with `/fix-game`. Mutations require `reason`.

| Command                                                | When to use                                                                                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspect`                                              | Read-only status, checks, repair suggestions and detailed export. No database lookup.                                                                                           |
| `finalise`                                             | Commit a completed ordinary draft or restore a missing selection marker. Leave method blank for a completed pre-start draft; otherwise choose the actual method.                |
| `unfinalise`                                           | Remove the selection marker and eligible stale session; retain assignments.                                                                                                     |
| `clear-session`                                        | Clear a stale ordinary team session only if no uncommitted draft picks would be lost.                                                                                           |
| `repair-draft`                                         | Re-arm an interrupted draft timer or automatically restore its uniquely provable turn. Refuses ambiguous counters, late/veto history when correcting a turn, and stale rosters. |
| `draft-pick player:<IGN suggestion>`                   | Record a captain's verified pick from the eligible pool using normal draft progression.                                                                                         |
| `start`                                                | Mark an already-started match started without normal start side effects or voice moves; choose actual method only if missing.                                                   |
| `restore-prestart`                                     | Return to idle pre-start only if the actual match has not started and no end/result evidence exists.                                                                            |
| `add-mvp-vote voter:<IGN> target:<IGN>`                | Record a verified missing vote once. Choose voter first, then an eligible teammate.                                                                                             |
| `reset-mvp`                                            | Clear both teams' votes and recorded voters; players must vote again, including for voting Elo eligibility.                                                                     |
| `reset-captain-bans`                                   | Clear captain bans, counters and locks before deadline/announcement; retain organiser bans.                                                                                     |
| `organiser-ban action:<add/remove> class:<suggestion>` | Choose action first, then a valid class. Remove suggestions show only organiser-owned bans.                                                                                     |
| `no-elo`                                               | Mark explicitly unrated and disable Double Elo. Never force rating eligibility.                                                                                                 |

## Common incidents

- Draft timer stalled or wrong turn: use `repair-draft`. No need to determine RED or BLUE manually. If it refuses, inspect the detailed draft state; do not override it.
- Draft completed but confirmation lost: use `finalise` without method. For an already assembled or started match with a missing marker, choose the actual method. Verify Discord roles before continuing.
- Team picking incorrectly active: use `clear-session` if no uncommitted draft picks exist; otherwise use `repair-draft` or `finalise` as appropriate.
- Lifecycle is wrong: use `start` only if real play started, or `restore-prestart` only if it has not. Neither forcibly unlocks an active workflow.
- MVP vote failed: verify the voter and target; use `add-mvp-vote`. Individual deletion is unsupported because the original target of each vote is not recorded.
- Class bans incorrect: choose the appropriate repair before public announcement. Do not silently change rules mid-match.
- Shutdown failed or persistence uncertain: inspect and preserve the match ID. Follow the existing recovery procedure, checking durable state and logs. Never clear a persistence gate, force another save or award Elo manually.

## Safety and scope

Random generation retains selected captains on opposite teams (on their assigned sides when available) and shuffles the remaining roster. Elo and balanced generation continue to choose captains according to their own rules. `/team reset` retains valid captains on their sides and resets other assignments; generated-team confirmation synchronises Discord captain roles.

Registration, draft and team displays keep whole entries and split long sections into numbered fields in the same message, targeting full visibility through 60 players with valid Minecraft IGNs. Beyond realistic roster sizes, an explicit omitted-player count may appear; authoritative registration and eligibility remain unchanged. `/recover-game` accepts legacy single-field rosters and validates numbered continuations, rejecting missing, duplicate, ambiguous or truncated entries rather than reconstructing an incomplete roster. Recovery confirmation previews split long roster and vote fields, but still refuse confirmation if the complete evidence exceeds Discord's message budget.

There is no arbitrary flag, timer, player identity, role, winner, database or history editor. Scenario-specific mutations, reconstructing a lost draft with ambiguous picks, undoing arbitrary picks, overriding an active workflow, and rewriting committed results are deliberately unsupported. Ended-game MVP repairs are in-memory; existing active-game snapshots do not support ended games. Pre-start fields already supported by recovery snapshots use the existing snapshot format.

Use `/recover-game` for the existing recovery workflow when the live match context has been lost; use `/restart` only through its normal guarded path. Neither should be used to bypass an unresolved shutdown. `/game diagnostics` is the existing read-only lifecycle view; `/fix-game inspect` adds repair-specific state.

Audit logs record the organiser, guild, game identifier, operation, redacted reason and outcome. Confirmation records are bounded and expire without a periodic background job. Repair operations do not add normal gameplay database lookups. Optional presentation failures are logged separately; no ambiguous message send is blindly retried.
