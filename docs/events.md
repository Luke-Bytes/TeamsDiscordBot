# Standalone events

Standalone events provide tournament and other one-off sign-ups separately from friendly-war games. Signing up never registers someone for a game or changes Elo, seasons, or team roles. Each server has one current event; previous events and their applications remain in the database.

## Server setup

Create a text channel such as `tournament-sign-ups` and a participant role. Add their IDs to `config.json`:

```json
{
  "channels": { "eventSignUps": "SIGN_UP_CHANNEL_ID", "eventCategory": "EVENT_CATEGORY_ID" },
  "roles": { "eventParticipantRole": "PARTICIPANT_ROLE_ID" }
}
```

Merge these keys into your existing channel and role objects. The keys are optional for installations that do not use events. The bot needs access to the sign-up channel and Manage Roles; its highest role must be above the participant role. Existing `organiserRole` members manage events and inspect answers. `channels.eventCategory` is optional for sign-up-only events, but required for team resources. Set it to an existing category in the same server, with enough room for two channels per team and a free server role per team. The bot needs Manage Roles, Manage Channels, View Channel, Read Message History, Send Messages, Connect and Speak in the server and category, with its role above the event roles. View Audit Log is needed to investigate uncertain resource creation. The configured organiser role must be distinct from event team roles. Player sign-up forms and review screens are private. Organiser `/event` results and CSV exports are visible in the invoking channel; use a restricted staff channel for applicant data.

## Organiser workflow

1. Create a draft with `/event create title:... description:... terms:...`. Set optional `starts-at`, `deadline`, and `capacity` options. Dates use ISO format with a time zone, such as `2030-06-01T19:00:00Z`. Use `capacity:0` for unlimited capacity and `deadline:none` to clear a deadline when editing. Save the returned event ID: drafts are not current events, so supply `event:<ID>` when configuring or opening them. To permanently discard an unused draft, use `/event delete event:<ID>` and confirm the private prompt. Only never-opened drafts without sign-ups can be deleted; opened and finished events are protected.
2. Build the form with `/event question add`, `edit`, `remove`, and `move`. Set `label`, `type`, and optional `required` (default true); separate choice `options` with `|`. Editing/removing uses a 1-based `number`; moving also uses a 1-based `position`. Questions can be required or optional short text, long text, single choice, or multiple choice. Preview with `/event preview`. Questions can also be edited again while an opened event is **CLOSED**.
3. Open the event with `/event open`. This makes it the current event. Questions are frozen while **OPEN**, but organisers can use `/event close`, change questions, check `/event preview`, then `/event reopen`. Terms remain frozen after the first opening. A question edit cannot invalidate existing confirmed/reserve answers (for example, changing choice options or adding a required question). Existing answers are preserved, and any in-progress forms must be restarted after a change. Metadata, capacity, and the deadline can still be corrected. Capacity cannot be reduced below the confirmed player count.
4. Inspect `/event stats` for total entries, confirmed places, reserves, withdrawals and remaining capacity. Use `/event responses` to browse submitted answers in a paged embed grid, one question at a time (`question:2` selects question 2, `page:2` moves to the next six applicants). Use `/event roster` for names/statuses, `/event response player:<user>` for complete individual answers, or `/event export` to download all answers as CSV. Only organisers can run these commands, but their results (including additional pages and attachments) are visible to anyone with access to the invoking channel. Exports and responses may contain personal information; run them in a restricted staff channel.
5. Use `/event close` to stop regular admission manually and `/event reopen` to allow it again, subject to capacity and deadline. **Closing still permits reserve sign-ups and existing sign-up edits**, so avoid making conflicting form changes while these are in progress. Use `/event finish` only when the event is finished: it stops all player changes and promotions and removes participant roles.
6. Use `/event remind` to ping unfinished applicants in the configured sign-up channel. It scans surviving public `/sign up` acknowledgements since the current event opened and excludes everyone with a saved application (including reserves and withdrawals). Repeated attempts count once; deleted acknowledgements and messages without user metadata cannot be recovered. It works while the event is open or accepting reserves, and needs View Channel, Read Message History and permission to send messages. Running it again can remind the same unfinished players again.
7. Create a new draft for the next event. Finish the current event before opening another. Use `/event list` and `/event view` to find historical events without replacing their records.

The form supports up to 20 questions, up to 25 options per choice question, and up to 1,000 characters per text answer. Forms, terms, and answer reviews are paginated where needed.

## Player workflow

In the configured sign-up channel, use `/sign up` (with `minecraft-username` if needed). Existing players reuse their stored Minecraft identity. Newcomers can supply their Minecraft username directly or use the private **Enter Minecraft IGN** prompt that appears when no account is linked. The bot verifies the IGN and links it when the event form is submitted; a failed identity lookup requires retrying. This never registers them for a Friendly War game. Event sign-up cannot overwrite an existing linked player's current IGN.

The /sign command responds publicly so people can see sign-up activity. The questionnaire, answers, terms review and `/sign view` details are sent only to the applicant in private Discord responses. A successful submission posts a public confirmed/reserve status without revealing answers. Complete the questions, review the answers and terms, and explicitly agree to submit. The submission page includes this notice: “Organisers may select answers from this form to display alongside your Minecraft name during public event team picking. These selected answers may be visible to everyone with access to the team-picking channel.” Only a submission accepting the current notice acknowledges it. Previous applications remain valid, but their answers must stay hidden during public picking until the applicant explicitly accepts the notice using `/sign edit`. This does not change organiser access to existing responses or exports. An abandoned form does not create an application or replace previously saved answers. Private form sessions expire after 30 minutes and must then be started again.

Use `/sign view` to see your application (including your own assigned team and whether you are a playing or non-playing captain, if applicable), `/sign edit` to correct it, and `/sign withdraw` if you cannot attend. Confirmed players and reserves can edit or withdraw until the event is marked finished. Editing keeps your reserve position; withdrawing and rejoining puts you at the end of the queue. Active sign-ups display the player's current linked Minecraft account, and `/username update` changes active sign-up account fields alongside the main player identity. Withdrawn applications and finished events retain the IGN and UUID saved in their historical records. An in-progress sign-up form must be restarted if its linked account changes.

## Capacity, closure, and reserves

An application is confirmed while regular admission is open, the deadline has not passed, and there is capacity. Otherwise the player can apply as a reserve. Capacity and deadline closure are automatic. Manual closure also stops regular admission, even when places remain.

When a confirmed player withdraws, the earliest reserve is automatically promoted before a new applicant can take the place. Promotions continue after the regular deadline and manual closure until the organiser finishes the event. Reserve applications also remain available until finishing. The event start date itself does not stop applications or promotions.

Organisers can use `/event promote player:<user>` (optionally `event:<ID>`) to confirm a specific reserve, even after the deadline or manual closure. This intentionally bypasses the reserve queue and automatically raises a full event's capacity to fit the selected player, in the same database transaction. Existing free slots are used first; unlimited capacity stays unlimited. Use `/event reserves` to see only the current reserves, ordered by queue position. The player must already have a reserve application, and the event must be active. Sign-up answers and disclosure acceptance are preserved; this does not reopen sign-ups or assign a team.

Only confirmed players receive the participant role. Promotion does not send a private notification. Roles are removed after withdrawal or finishing. A member who leaves and later rejoins is checked again for their current participant role. Discord failures are retried every minute and after restart using database state, so the saved application status remains authoritative.

Without a configured capacity there is no player limit. If such an event is manually closed or past its deadline, reserves remain queued: each confirmed withdrawal promotes only one reserve. Reopening before the deadline admits all queued reserves. Without a deadline, regular admission has no time limit. Changing the deadline or capacity can make regular admission available again, unless the event was manually closed.

## Standalone event teams

The team domain supports up to 16 teams per event. It is independent of Friendly War teams and does not affect Elo. All team and draft commands accept an optional `event` ID (default: current event). Team and participant autocomplete returns stable event-scoped IDs; use `/event team list` to inspect teams and their IDs.

### Commands

| Command | Options and purpose |
| --- | --- |
| `/event team create` | `name`, optional `capacity` (playing slots; 0 = unlimited) |
| `/event team edit` | `team`, optional `name` and/or `capacity` |
| `/event team captain` | `team`, `participant`, `playing:true` or `false` |
| `/event team assign` | `team`, `participant` (one player or up to 50 space-separated IGNs, mentions or IDs) |
| `/event team bulk-assign` | `team`, `players` (up to 50 IGNs, Discord mentions or IDs), optional `transfer` |
| `/event team transfer` | destination `team`, `participant` |
| `/event team remove` | `participant` |
| `/event team delete` | `team` (must be empty) |
| `/event team list` | Team memberships, captains, capacity and IDs, including historical events |
| `/event team confirm` | Confirm manual teams or a draft awaiting confirmation |
| `/event team sync` | Retry reconciliation; optional repair arguments below |
| `/event draft start` | `format:Standard` or `Snake`, `order`, optional `questions` and `publish` |
| `/event draft status` | Inspect saved progress and recover missing displays |
| `/event draft cancel` | Cancel an unfinished draft, preserving teams and valid captains |
| `/event vc start` | Move confirmed assigned players from team-picking VC to their own team VCs |
| `/event vc end` | Move confirmed assigned players from their own team VCs back to team-picking VC |

### Manual roster import

For quick manual assignment, use `/event team assign team:Alpha participant:PlayerOne PlayerTwo PlayerThree`. Paste the full list into the existing participant field instead of selecting a single suggestion. Single-player autocomplete still works. Assignment saves immediately, atomically validates the entire list, skips members already in the destination team, and never transfers players from another team. For a preview or opt-in transfers, use `/event team bulk-assign team:Alpha players:PlayerOne,PlayerTwo,PlayerThree`. Select the existing team from autocomplete. Commas, whitespace, semicolons and pipes separate identifiers. Review the private preview and click **Confirm bulk assignment** within five minutes. All players must have confirmed applications; unknown, ambiguous, withdrawn or reserve entries block the entire batch. Duplicate identifiers and members already in the destination team are skipped, including captains. Set `transfer:true` only to move existing ordinary members from another team; captains cannot be transferred in bulk. No changes are made if the preview is cancelled, expires, or becomes stale. Before team confirmation, playing capacity is enforced; after confirmation it is advisory. Bulk assignment is blocked during unfinished drafts. Repeat for each team, appoint captains if needed, then use `/event team confirm` if not already confirmed. Discord reconciliation is attempted once after each saved batch.

### Draft example

After creating teams Alpha, Bravo, Charlie and Delta and appointing their captains, run `/event draft start format:Snake order:Bravo|Alpha|Delta|Charlie`. The explicit order is the first-round picking order. Names are matched case-insensitively, or use exact team IDs from the list if a name contains a separator or is ambiguous. Every team must occur exactly once. Draft capacity is balanced automatically across playing participants; do not manually assign non-captains before starting.

No answers are public by default. To publish questions 1 and 3 from `/event view`, add `questions:1|3 publish:true`. Stable question IDs are also accepted. Review the question labels first: the selected answers are visible to everyone with access to the shared picking channel. Older form revisions and legacy unacknowledged answers are hidden; applicants can explicitly accept the current form using `/sign edit`. The public displays have page buttons, current captain, playing counts and available names. Captains type a Minecraft IGN or Discord mention in that channel. Even the last player must be picked manually. Confirm using the organiser button or `/event team confirm` after all picks. Draft start creates roles but does not assign them or create team channels until confirmation.

### Synchronisation and recovery

If a command reports pending Discord work, the database operation is still authoritative. Use `/event team sync` to retry, and `/event draft status` to recover displays. For an uncertain creation, inspect the audit log against the reported operation token. Use `/event team sync team:<ID> token:<token> resource:<verified-ID>` to recover a uniquely proven resource, or `team:<ID> token:<token> investigated:true` only after investigating and verifying that no creation occurred. The bot validates the repair against the exact pending operation. Never substitute an unrelated resource.

Team assignments and captain participation appear in `/event roster`, `/event export`, `/event view` summaries and the applicant's private `/sign view`. Finished events are read-only. The shared picking channel needs View Channel, Send Messages and Read Message History permissions in addition to team-category permissions.

- Create named teams while the event is active. Select one confirmed applicant as each team's captain, either playing (occupies a playing slot) or non-playing (does not occupy a playing slot). Both types must have a confirmed application. Team membership is linked to the saved application, not the Minecraft username.
- For a captain draft, set the captain order explicitly and choose standard (the same team order each round) or snake (reverse the order each round). Pick eligible confirmed applicants by IGN or Discord mention. Only the current captain may pick. Select only the questions necessary for picking; the public picking channel must show only selected answers from applicants who accepted the current publication notice. Legacy unacknowledged applicants can still be picked.
- Standalone event drafting and Friendly War team picking share the configured team-picking channel and cannot run at the same time. Complete or cancel the event draft before normal picking. There is no pause/resume workflow.
- For manual teams, assign confirmed applicants and captains directly, then confirm the teams. Each team must have one captain and at least one playing member. For drafts, confirm after picking is complete. Database confirmation and Discord readiness are separate: a saved assignment is authoritative even if role or channel creation fails.
- Once confirmed, each team has its own dynamic role, private text channel and restricted voice channel. Members can join voice themselves, or organisers can use `/event vc start` and `/event vc end` for bulk moves. These use the configured `teamPickingVC`, require Move Members permission, and only move confirmed assigned event participants currently in the relevant source VC (including non-playing captains). Disconnected players and unrelated users are left alone; missing team channels or failed moves are reported. Voice moves do not change the event or Friendly War lifecycle. Team members and organisers have channel access, but Discord administrators can bypass channel permission overwrites. Renaming a team should reconcile the associated resource names.
- Transfers, removals, captain changes and other manual corrections are performed outside unfinished drafts. Withdrawals remove the applicant from their team, queue role reconciliation and attempt to notify their former team text channel if it exists; a captain withdrawal invalidates an unfinished draft, which must be cancelled before starting again. Reserve promotion does not automatically assign the promoted player to a team.
- Draft ownership, picks and membership survive restart; unfinished private sign-up sessions do not. Cancelling a draft releases picking ownership and rolls back that draft's picks, not the configured teams and captains.
- Reconciliation retries pending Discord resource and membership work every minute and on restart. Check permissions, role hierarchy and capacity if it fails. If a creation outcome is uncertain, do not create replacements by name. Investigate the exact operation token and audit-log evidence; recover an exact uniquely verified resource, or authorise retry only after investigating that no creation evidence exists. Database membership is not rolled back on Discord failure.
- Before finishing an event, confirm any existing teams and complete or cancel an unfinished draft. Finishing makes the event read-only, removes the participant and team roles and deletes the team's text and voice channels through reconciliation. Team assignments are retained for historical views.

## Standalone event matches

Once teams have been confirmed and their Discord resources are synchronised, organisers can schedule and record practice or official event matches. These are persistent numbered records in the existing MongoDB database, **not** regular Friendly War games. They do not touch GameInstance, Elo, normal game history, normal player statistics, seasons, titles or the usual red/blue roles. Normal games and event announcements can coexist; event match start does not move voice members.

### Schedule and check availability

Example (use the actual scheduled date/time):

`/event-game announce type:OFFICIAL title:Round 1 sides:red=eggs+meramii|blue=wized+banting time:2027-01-30T19:00:00Z map:Coastal settings:Double damage, no SWA players_needed:8 side_players_needed:18`

- `type` is required: PRACTICE or OFFICIAL. Settings are organiser-entered text, saved verbatim; dates use ISO format with timezone.
- Separate opposing sides with `|` and allies within a side with `+`. Use `eggs|wized` for traditional 1v1; `eggs+meramii|wized+banting` for two allied sides; `eggs|wized|meramii` for three sides; `eggs|wized|meramii|banting` for four. Uneven alliances and subsets are supported.
- Optional colours use `red=`, `blue=`, `green=`, or `yellow=` before a side. Each explicit colour and each team may occur once. Use exact team IDs for ambiguous names or names containing `+`, `|` or `=`. Side IDs A–D are allocated from the supplied order; team-count formats are derived from the side composition (e.g. 2v2 means two event teams on each of two opposing sides, not four individual players). Team names and IDs are snapshotted; alliances never merge permanent rosters.
- The bot sends one message per participating team's private text channel, mentioning only that team's role and seeding ✅. The bot needs Embed Links, Add Reactions, Read Message History and permission to mention the non-mentionable team roles (Mention Everyone); the existing ownership and exact private-channel permission checks must also pass. The bot never pings @everyone.
- Players react with ✅ to indicate they can play, and remove their reaction if unavailable. Only confirmed signups with a playing membership in the receiving team count; non-playing captains, reserves, outsiders and bots do not. Players can react after a snapshot is closed, but this cannot change the recorded snapshot.
- `/event-game registered` shows only players who registered by reacting with ✅, grouped by invited team, for the latest scheduled or in-progress game in the selected event. Specify `game:1` to inspect a particular game. Discord retrieval failures are explicitly unknown, not zero; closed registrations show the saved snapshot. Use `/event-game view game:1` for detailed eligibility and readiness information. Optional `players_needed` applies to every team; `side_players_needed` applies to combined allied-side availability. If both are provided, both conditions must hold.
- `/event-game close game:1` freezes eligibility and retrieves the reaction users. Verified teams remain frozen across retries; failed reads leave the state CLOSING. Retry close to fetch unverified teams, or use `accept_unknown:true` to explicitly finalise missing data. Finish publishing first unless accepting unknown results. Snapshot capture is a sequence of Discord reads, not a simultaneous server-wide reaction transaction. The database records the finalisation time separately.
- If publication is partial, use `/event-game view game:1` to see PENDING (not sent), SENDING (uncertain POST), SENT (message saved, reaction pending), READY, or SKIPPED. `/event-game publish game:1` retries unsent posts and checkmark seeding without reposting saved messages. For SENDING, find the exact bot-authored announcement in the stored team channel and use `/event-game recover game:1 team:<ID> message:<message-ID>`; the message footer and author must match the game/team. If no exact message can be recovered, investigate the attempt token, then use `/event-game resolve-delivery game:1 team:<ID> attempt:<token> decision:retry|skip reason:<investigation>`. Retry only after verifying no message exists; a manual retry of an ambiguous POST always carries residual duplicate risk. The bot never automatically resends an uncertain POST. A skipped delivery is unknown for availability. Delivery is operator-recoverable after restart; it is not an automatic background job. If a stored role or channel ID has been replaced, an existing delivery will not silently target a new resource.

### Record a match

| Command | Purpose |
| --- | --- |
| `/event-game start game:1` | Record actual start now (optional `actual_start` ISO time); no normal game or voice side effects. |
| `/event-game result game:1 winner:red` | Record winning side; a start command is not required. |
| `/event-game result game:2 placements:green\|red\|yellow\|blue` | Record known placements, with the first side winning. Use `+` for ties, e.g. `outcome:DRAW placements:red+blue\|green`. Explicit sparse ranks use `1=red\|3=green`. |
| `/event-game result game:3 outcome:FORFEIT winner:red forfeits:blue` | Record forfeit, specifying forfeiting side(s) separated by `|`. |
| `/event-game result game:4 outcome:CANCELLED` | Resolve a cancelled match; ABANDONED and VOID are also available. |
| `/event-game cancel-availability game:4 reason:Game cancelled` | Cancel outstanding availability for a cancelled, abandoned or voided match. Previously closed snapshots remain intact. |
| `/event-game classify game:1 type:PRACTICE revision:<current> reason:<reason>` | Correct classification before the event finishes. |
| `/event-game result game:1 winner:blue revision:<current> reason:<reason>` | Explicit result correction. Read the current revision from view; stale competing changes are rejected. |
| `/event-game participants game:1 team:eggs players:IGN1 IGN2 revision:<current>` | Record actual players for a particular playing team. See participation policy below. |

Use `notes`, `actual_start` and `actual_end` on result when known. To correct an erroneously recorded actual time, set it to `unknown`. A result without actual timing never invents start/end from scheduled time or submission time. Winner-only results do not fabricate unknown placements; tied ranks use competition ranking. A result completes the match, not availability. A classification or result correction has previous/new data, actor, reason and timestamp in the saved audit log. Repeating the same result is idempotent. The bot attempts to refresh existing announcement embeds without another ping; the database remains authoritative if Discord edits fail.

### Actual participation policy

Availability is not attendance. Record each participating team's actual player list after starting or entering a result. Players are resolved against the event roster by IGN, signup ID, Discord mention or ID (space/comma/semicolon/pipe separated, up to 50 per team). The organiser supplies the game revision from view. A confirmed signup assigned as a playing member of that team is normally required. With explicit `substitutions:true`, a confirmed player from another team or an unassigned confirmed applicant may play without altering permanent memberships; non-playing captains, reserves and withdrawals are not eligible. Duplicate identities within or across playing teams are rejected. Record `players:none` if a team had no actual players. Replacing an already-recorded team list needs a reason and current revision.

Participation is UNRECORDED, PARTIAL (some teams recorded), or COMPLETE (every participating team explicitly recorded). Player ID, Discord ID, Minecraft UUID and IGN, actual team and side are snapshotted at recording time and do not change with later transfers/withdrawals/IGN updates. Record promptly: the bot cannot infer a prior IGN or former eligibility if a historical participant changed identity or withdrew before the organiser recorded them. No player performance is inferred from reactions or partially recorded games.

### Match history, analysis and completion

`/event-game view game:1` shows the full match, sides, settings, delivery, availability, result, actual players and revision. `/event-game history` shows recent records; use the displayed `before:<number>` cursor for stable pagination. `/event-game stats` defaults to official completed competitive games; specify `type:PRACTICE` or `type:BOTH`. History and export default to both classifications. All three support optional `team` (stable historical ID or unambiguous historical/current name), `map`, `format` and `status` filters. Team filters select matches involving the team, retaining all their opposing teams.

One match counts once, even with several teams on a side. Each constituent winning team receives one win appearance. A forfeit is a competitive win for the winning side and loss for the other sides. A draw with no placements counts all sides as drawn; when placements are provided, only tied-first sides are drawn, known lower sides lose, and unknown lower-side outcomes are not fabricated. Win rates use known wins/losses/draws; average placement uses only explicitly recorded ranks. Cancelled, abandoned and voided matches are excluded from ordinary competitive statistics. Actual durations require both actual timestamps. Player statistics include only complete actual participant records and show coverage. No Elo, automatic tournament points, brackets or tie-break rules are introduced.

`/event-game export` provides separate CSV files: matches (one row per unique match), sides-teams (one row per team appearance), availability (one row per eligible player in saved snapshots, with verified/available flags), and participants (actual recorded players). Join on game_id; do not count team appearance rows as unique matches. Live OPEN reaction data is not exported as a frozen snapshot. Signup questionnaire answers are never included. Use a restricted staff channel for organiser results and identity exports.

Use `event:<ID>` to inspect historical matches after another event becomes current, including after team channels/roles are deleted. Before `/event finish`, resolve every SCHEDULED/IN_PROGRESS match and close or cancel every OPEN/CLOSING availability snapshot. These checks share the event transaction lock with match creation and result changes. Finished events remain read-only; Discord cleanup does not delete historical games or snapshots.

## Records and deployment

The additive Prisma models are `StandaloneEvent`, `EventSignup`, `EventGuildState`, `EventTeam`, `EventTeamMembership`, `EventDraft`, and `EventGame` (with embedded match sides, delivery, availability, results, participants and audit records). The optional `draftDisclosureVersion` records the accepted publication notice for the submitted answers; no historical applications are backfilled. Applications are unique per event and Discord user. Withdrawn applications retain their last submitted answers; editing replaces answers rather than storing a full answer revision history. Acceptance timestamps and form revision are retained. The current event is server-specific and historical events remain accessible to organisers.

Before deployment, review the schema changes and follow your normal backed-up MongoDB schema deployment process. Generate the Prisma client with `npm run build`. Deploy the additive collections/indexes using the normal reviewed Prisma/MongoDB process, including the unique indexes on `(eventId, discordUserId)`, `guildId`, and event game `(eventId, number)` and `requestId`, before opening an event. MongoDB transactions require a replica set, as do the existing transactional bot flows. No production database update is performed by building or by the offline tests.

Register the new slash commands through the bot's normal startup process. Prefer a development guild for initial validation; global commands may take time to appear. Verify a complete draft/open/signup/withdraw/promote/finish cycle with a test event before announcing the first real event. Do not use maintenance scripts to deploy this feature.

On restart, incomplete private forms must be restarted. Persisted events, applications, and pending role synchronisation survive. If role updates fail, check Manage Roles, role hierarchy, channel access, and whether the member still belongs to the server. Do not repeatedly re-submit an application to repair a role.
