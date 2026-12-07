# Emergency live-game repair

`/fix-game` is an organiser-only, developer-operated emergency command available in production. Use normal game commands first. This is not a general administration or database editor.

## Before making a repair

1. Run `/fix-game inspect` and `/fix-game validate`. The inspection includes an ephemeral JSON attachment with current in-memory roster, lifecycle, draft, MVP, ban and recovery information. Treat it as operational data.
2. Check the actual match and Discord channels. Do not assume a displayed status proves whether Minecraft play has started or finished.
3. Choose the smallest repair. Each mutation requires a reason and a separate confirmation within two minutes. The original organiser must confirm in the same guild and on the original message. Changes to the game/session since preview, active operations, expired buttons and unresolved recovery reject the repair. An unsuccessful confirmation requires a fresh preview.
4. Inspect again after applying. Repairs do not generally reconcile Discord roles, channel membership or old messages; verify them before using the normal next workflow. Do not repeat a repair merely because its response failed.

## Command reference

All paths below begin with `/fix-game`. All mutations require the `reason` option.

| Path                                            | Purpose and restrictions                                                                                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inspect`                                       | Read-only summary and sanitised export. No database lookup.                                                                                                                                                                                |
| `validate`                                      | Read-only consistency findings; not a proof of durable persistence or full Discord consistency.                                                                                                                                            |
| `teams clear-session`                           | Invalidate a stale ordinary team session without changing committed assignments or registrations. Refuses to discard uncommitted draft picks.                                                                                              |
| `teams unfinalise`                              | Remove the recorded selection method and invalidate an eligible stale session while retaining committed team assignments.                                                                                                                  |
| `teams finalise`                                | Commit a valid completed ordinary draft; omit method for a draft. For already assembled teams with no session, specify the genuine existing selection method. Only recorded late signups may remain undecided. Does not invent a manual method or draft history. |
| `teams resume`                                  | Re-arm an interrupted ordinary draft timer without changing picks, if the recorded turn and pool are valid.                                                                                                                                |
| `draft pick player:<user>`                      | Pick an eligible player on behalf of the current captain using normal draft progression. May advance or complete the draft.                                                                                                                |
| `draft set-turn team:RED/BLUE`                  | Restore only a turn provable from recorded ordinary draft/snake progression; rejects ambiguous counters and late/veto history.                                                                                                             |
| `state restore-prestart`                        | Restore idle, unfinished pre-start status only when the actual match has not started and there is no end, winner or MVP evidence. No forced unlock.                                                                                        |
| `mvp add-vote voter:<user> target:<user>`       | Record a verified missing eligible vote once, including normal voter eligibility.                                                                                                                                                          |
| `mvp reset`                                     | Clear both teams' aggregate votes, recorded voters and MVP selections together. Voters must vote again; this also resets voting Elo eligibility.                                                                                           |
| `bans reset-captains`                           | Before start, deadline and announcement: clear captain ban lists, counters and locks, retaining organiser bans.                                                                                                                            |
| `bans organiser action:add/remove class:<name>` | Before start and ban announcement: modify only organiser-owned bans using a valid class. Cannot add duplicate or modifier-protected bans.                                                                                                  |
| `settings no-elo`                               | Mark the match explicitly unrated and disable Double Elo. Never force rating eligibility.                                                                                                                                                  |

## Common incidents

- Team picking is incorrectly active: inspect; if the stale session contains no uncommitted draft picks, use `teams clear-session`, then the normal selection workflow. If picks exist, resume instead.
- Team picking is incorrectly marked finished: use `teams unfinalise` before the match begins. Verify existing assignments. Do not regenerate if you want to keep them.
- Draft completed but confirmation was lost: use `teams finalise` without a method. The command validates the actual registered players and captains before committing the proposal. Verify Discord roles and use normal game start.
- Draft turn is wrong: use inspection to check first pick, counts, mode and remaining pool. Use `draft set-turn` only for the derived expected turn. If the state is valid but the timer stalled, use `teams resume`. Use `draft pick` only on a captain's verified choice.
- Lifecycle is wrong: use `state restore-prestart` only if you have verified that real play has not started. Then resume normal team/game commands. A running workflow cannot be forcibly unlocked.
- MVP vote failed: verify the voter and target and use `mvp add-vote`. If the aggregate ledger is unreliable, reset both teams and invite them to vote again. Individual vote deletion is not supported because the original target of each vote is not recorded.
- Captain or organiser class bans are incorrect: use the relevant pre-start ban repair before announcements/deadline. Once publicly announced, do not silently change rules mid-match.
- Shutdown failed or persistence is uncertain: inspect and preserve the match ID. Follow the existing operations/recovery procedure, checking durable state and logs before taking further action. Never clear a persistence gate, force another save or award Elo manually.

## Safety and scope

Random generation retains selected captains on opposite teams (on their assigned sides when available) and shuffles the remaining roster. Elo and balanced generation continue to choose captains according to their own rules. `/team reset` retains valid captains on their sides and resets other assignments; generated-team confirmation synchronises Discord captain roles.

Registration, draft and team displays keep whole entries and split long sections into numbered fields in the same message, targeting full visibility through 60 players with valid Minecraft IGNs. Beyond realistic roster sizes, an explicit omitted-player count may appear; authoritative registration and eligibility remain unchanged. `/recover-game` accepts legacy single-field rosters and validates numbered continuations, rejecting missing, duplicate, ambiguous or truncated entries rather than reconstructing an incomplete roster. Recovery confirmation previews split long roster and vote fields, but still refuse confirmation if the complete evidence exceeds Discord's message budget.

There is no arbitrary flag, timer, player identity, role, winner, database or history editor. Scenario-specific mutations, reconstructing a lost draft with ambiguous picks, undoing arbitrary picks, overriding an active workflow, and rewriting committed results are deliberately unsupported. Ended-game MVP repairs are in-memory; existing active-game snapshots do not support ended games. Pre-start fields already supported by recovery snapshots use the existing snapshot format.

Use `/recover-game` for the existing recovery workflow when the live match context has been lost; use `/restart` only through its normal guarded path. Neither should be used to bypass an unresolved shutdown. `/game diagnostics` is the existing read-only lifecycle view; `/fix-game inspect` adds repair-specific state.

Audit logs record the organiser, guild, game identifier, operation, redacted reason and outcome. Confirmation records are bounded and expire without a periodic background job. Repair operations do not add normal gameplay database lookups. Optional presentation failures are logged separately; no ambiguous message send is blindly retried.
