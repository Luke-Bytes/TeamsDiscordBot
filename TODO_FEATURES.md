# Friendly Wars - Feature Backlog

A living list of proposed features to revisit later. Items are ideas, not committed implementation specifications. Check the current repository before starting work, reuse existing services and commands where practical, and update this list as features are implemented or reconsidered.

## Pending features

### [ ] Shareable player cards

**Audience:** Players | **Estimated effort:** Small to medium

- Generate an attractive, shareable image of a Friendly Wars player's profile and key statistics, suitable for posting in Discord.
- Include the player's IGN, selected title, and relevant stats such as games played, wins, win rate, MVPs and captain appearances. Consider a Minecraft avatar and consistent Friendly Wars branding.
- Allow players to generate their own card or another player's, with an optional season or career view. Only show Elo and ranked placement for an appropriate Ranked season.
- Reuse public profile/statistics services and consider the existing tier-list image rendering infrastructure. Do not expose private profile or moderation data.

### [ ] Community records

**Audience:** Players and organisers | **Estimated effort:** Small to medium

- Provide a browsable `/records` command (working name) for noteworthy Friendly Wars achievements across recorded history, with optional season filtering.
- Possible records: most games, wins, MVPs and captain appearances; longest winning streak; highest recorded Ranked Elo; largest match; and longest or shortest recorded match where reliable timestamps exist.
- Display the record holder(s), value, season or match context where relevant, and ties fairly. Distinguish career totals from single-season records and saved Elo from any unavailable historical peaks.
- Reuse the statistical rankings and season recap calculations where appropriate. Use completed, saved games; include Relaxed/unrated games in applicable non-Elo records. Clearly identify the scope and any historical data limitations.

### [ ] Map-focused statistics command

**Audience:** Players and organisers | **Estimated effort:** Small to medium

- Extend `/maps` or add a map statistics command (e.g. `/maps stats`) to explore historical Friendly Wars results by map.
- Support an overview of most/least played maps, games played, last played date and average match duration, plus a detailed view for a selected map.
- Allow optional player and season filters for personal map records: appearances, wins, losses, win rate, MVPs and captain appearances. Community-wide views may include RED/BLUE win rates and sample sizes.
- Make the output readable and interactive where useful. Show sample sizes and distinguish maps with no recorded games from missing data; avoid treating small samples as proof of skill or imbalance.
- Reuse the existing map enum/selection, player identity lookup and completed game participation data. No external API or new per-game statistics are required for the initial version.

### [ ] Smart pre-game registration reminders

**Audience:** Players and organisers | **Estimated effort:** Small to medium

- Automatically send a reminder for games announced well in advance, targeting players who registered a day or more before the game rather than pinging every registered player or the entire Game Notify role.
- Proposed initial policy (timings to confirm): send one reminder approximately 60 minutes before the scheduled start, only to current registrants whose most recent successful registration was at least 24 hours before the scheduled start. Recent signups, including someone who just registered, should not be mentioned. If nobody qualifies, do not post a reminder.
- Include the current start time and a concise reminder to attend or unregister if unavailable. Use explicit Discord allowed mentions for eligible players only; batch safely if necessary.
- Track the current registration time per player and game across all registration paths (slash commands, buttons, organiser/bulk registration). Unregistering and re-registering should refresh the timestamp; do not infer registration time from account creation or historical participation.
- Re-evaluate the roster and lifecycle at send time. Skip cancelled, started, finished or replaced games, and players who have since withdrawn. Integrate with the existing announcement time-edit and timer cleanup/recovery flows; prevent duplicate reminders from rescheduling or restart. If recovery cannot establish eligibility or whether a reminder was already sent, skip rather than risk an incorrect or duplicate ping.
- Investigate what registration timestamps and reminder delivery state must be retained in the existing game recovery snapshot. Keep this a separate reminder from captain nominations, class bans and scenario actions; avoid unnecessary new infrastructure.
- Test old versus recent signups, unregister/re-register, organiser and button signups, no eligible players, short-notice announcements, rescheduling, cancellation, restart/recovery and duplicate suppression using deterministic clocks and offline Discord mocks.

### [ ] Achievements and progression

**Audience:** Players | **Estimated effort:** Medium

- Introduce an interactive achievements menu (e.g. `/achievements [player]`) with unlocked achievements, progress towards remaining milestones and clear earning criteria.
- Include career participation, wins, streaks, MVPs, captaincy, map variety and scenario participation where reliable historical data exists. Consider tiered milestones and season-specific achievements.
- Build on the existing title, profile and statistics services rather than introducing a competing rewards system. Consider unlocking eligible titles immediately after a match is successfully saved, with concise notifications and cosmetic rewards rather than Elo bonuses.
- Support Ranked, Relaxed and individually unrated matches appropriately; restrict Elo and ranked placement achievements to eligible Ranked records. Backfill achievements from authoritative saved history where possible.
- Ensure awards are idempotent across retries and recovery, and define how corrected matches and season rollbacks affect achievements. Avoid incentives that encourage poor teamwork or MVP vote manipulation.

### [ ] Interactive game control dashboard

**Audience:** Organisers | **Estimated effort:** Medium

- Provide a persistent organiser-only Discord dashboard (e.g. `/game dashboard`) showing the current game stage, scheduled start, map, registration count, teams, captains, voice attendance, poll and class-ban progress, and team-plan status.
- Present relevant controls at each stage: edit announcement settings, manage registrations, select captains, generate teams, check voice attendance, start/end the game, manage MVP voting, confirm the winner and shut down.
- Highlight missing prerequisites, unresolved actions and known Discord synchronisation issues without implying that a partially completed operation succeeded.
- Reuse the existing command services, game feeds, diagnostics, permission checks and lifecycle guards. Keep the dashboard as a presentation and interaction layer over authoritative game state rather than a second state machine.
- Require confirmation for sensitive transitions, prevent duplicate or stale interactions, and handle refresh, deleted messages, restart/recovery and game replacement safely. Retain existing slash commands.

### [ ] Player check-in and reserve system

**Audience:** Players and organisers | **Estimated effort:** Medium

- Allow organisers to optionally open an attendance check-in window before a Friendly War. Registered players can confirm readiness or withdraw using simple Discord buttons.
- Show checked-in, unconfirmed and reserve counts, and give organisers a clear view of missing players before teams are generated.
- Consider optional capacity limits and a standby queue, notifying or promoting eligible reserves when places become available. Reuse the standalone event reserve-policy patterns and existing `/need` replacement workflow where appropriate, without mixing event and game registrations.
- Keep mandatory check-in optional for casual games. Define configurable deadlines, late arrivals, organiser overrides and what happens to unconfirmed registrations; do not silently remove players or alter finalised teams without an explicit policy.
- Integrate with registration buttons, roster changes, game timing edits, reminders and recovery. Prevent stale check-ins, duplicate promotions, excessive pings and conflicts with team selection or game start.

### [ ] Community analytics for organisers

**Audience:** Organisers | **Estimated effort:** Medium

- Provide an organiser-only analytics dashboard (e.g. `/analytics`) with selectable season/date ranges and breakdowns by map, game format and scenario where supported by saved records.
- Show attendance trends, unique and returning participants, first-time player retention, popular days/times, match duration, organiser activity and Ranked versus Relaxed/unrated participation. Define each metric and its denominator clearly.
- Consider optional lightweight post-game feedback on enjoyment, team balance, maps, modifiers and scenarios, with aggregated results to help organisers plan future games.
- Reuse existing game participation, season recap, statistical ranking and diagnostics services. Capture additional registration, withdrawal, check-in and preparation timestamps only where required for metrics not available from historical data.
- Distinguish missing historical data from zero values, show sample sizes and avoid misleading comparisons. Keep individual feedback and sensitive data restricted, minimise collection and avoid public ratings of individual players or captains.
- Use bounded queries and cached or paginated aggregates as appropriate; consider an organiser-only export if useful. Validate metrics against saved matches and handle corrections without double-counting.

## Completed features

Move completed entries here with a brief implementation reference when appropriate.
