# Discord presentation

Use the Friendly War announcement as the visual reference, not a universal layout. Read the relevant existing builder and tests before writing a new response.

## Choose the right surface

| Surface                             | Pattern                                                                                                                                                         |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Announcements                       | `util/AnnouncementEmbed.announcementEmbed`: green, short title, time and map inline, optional settings and actions.                                             |
| Structured reports                  | `util/DiscordPresentation.summaryEmbeds`: blurple, meaningful title, concise sections, one embed per message.                                                   |
| Rosters                             | `commands/EventPresentation.eventTeamListEmbeds`, `util/PlayerListFields.addPlayerListFields`: counts, captain-first where relevant, bounded lists.             |
| Statistics and history              | `commands/StatsCommand`, `logic/matchHistory/MatchHistoryPresentation`: meaningful fields and comparisons, omit unavailable metrics rather than inventing zero. |
| Draft displays                      | `commands/EventDraftPresentation`: preserve page controls, disclosure and ownership markers.                                                                    |
| Navi                                | `ai/DiscordAnswer`: preserve readable answer chunks and mention handling; prose answers need not be embeds.                                                     |
| Short acknowledgement or validation | Plain text is fine; state what happened and what to do next.                                                                                                    |
| Recovery/repair                     | Follow `commands/RecoverGameCommand` and `commands/FixGameCommand`; evidence, ownership and exact confirmation details take precedence over cosmetics.          |

For interactive management panels, follow the [Discord interaction design guide](discord-interaction-design.md) and [shared interaction contract](navigation/discord-infrastructure.md#shared-interaction-contract-vc-pilot). Show current state and the next valid action; remove obsolete controls, use readable labels and short mobile-friendly rows, and distinguish saved changes from failed or uncertain delivery. Keep private controls reopenable via a slash command and show verified availability separately from saved state. Discord.js 14.18.0 supports up to five action rows, five buttons per button row, one select per select row, 25 string options and 100-character custom IDs. Do not silently omit valid choices.

## Visual and language conventions

- Use spring green (#00FF7F) for announcements/success, blurple (#5865F2) for information, amber (#FFA500) for warnings or incomplete delivery, red (#ED4245) for errors. Existing team, rank, season and rarity colours may retain their meaning.
- Use a short human title, description for context and fields for distinct facts. Inline short comparable fields (time/map/count); full-width lists and long text. Limit emoji to useful headings or outcome cues. Footers are for navigation, caveats or required recovery markers, not duplicated titles.
- Use registration, registered players, reserves, teams and organisers consistently. Use labels such as “Registration closed”, “Awaiting confirmation”, and “On the reserve list” instead of enum values. Keep game numbers when users need them to select a game.
- Use Discord-localised timestamps (`util/Utils.formatTimestamp`) rather than ISO dates. Omit an actual start/end/result until known. Distinguish verified empty lists from unavailable data.
- Say “Teams created” rather than “Operation completed successfully”. If the save succeeded but notification failed, say both and offer the appropriate retry command. Do not expose arbitrary exception strings to players.
- Keep technical evidence (revisions, attempt IDs, audit, raw snapshots) in explicit authorised diagnostic views/exports and logs; never remove persisted IDs, custom IDs, verification footers, or message ownership evidence just because they are technical.

## Safety and limits

- Treat titles, team/player names, answers and notes as untrusted. Use existing escaping or `presentationText` for literal text; never interpolate arbitrary text into a mention. Set `allowedMentions: { parse: [] }` for non-pinging output. Intentional notifications must use explicit allowed users/roles; preserve their semantics. Preserve ephemeral/public boundaries, including follow-ups. Help renders role/context-filtered guidance privately, not feature actions; profile exploration and moderation review are distinct native user actions. Recovery outcomes must distinguish saved state from uncertain Discord delivery.
- Discord allows 2,000 content characters, 256 title/field-name characters, 4,096 description characters, 1,024 per field value, 25 fields, 2,048 footer characters, 10 embeds and 6,000 aggregate embed characters per message. Use bounded list helpers, pagination and separate messages. Keep whole roster entries where practical. Never silently truncate required recovery evidence.
- Do not rework machine-readable feeds, attachment exports, persisted control IDs or recovery markers into display text. Treat changes to those contracts as higher risk.

## Examples

**Instead of:** `PRACTICE • SCHEDULED • TBD • Duelstal` followed by unknown fields.

**Prefer:** “Practice game” / “Scheduled”, with time, map and applicable settings. If all announcements succeeded, say so once; if delivery is uncertain, give a recovery instruction.

**Instead of:** `Player — RESERVE (123…)`

**Prefer:** “Player — On the reserve list”. Use a non-pinging Discord user reference only if it helps identify the player.

## Regression checklist

Inspect payloads, not just service returns: title, fields, optional states, empty and long lists, escaped user text, mentions and visibility, actual success/partial failure, and update/recovery markers. Assert meaningful behaviour instead of freezing every word. Use the affected focused test scope and command-size tests if command builders change. No live messages for validation.
