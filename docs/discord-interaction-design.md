# Discord interaction design

This is the specialist design contract for commands, components and complete Discord workflows. Read [AGENTS.md](../AGENTS.md), [presentation](discord-presentation.md) and the [routing and session reference](navigation/discord-infrastructure.md#shared-interaction-contract-vc-pilot) before changing a workflow. Source, schema and registered tests remain authoritative.

## Design the journey

Start with the user's task and the current state, not a list of commands. Make the next valid action visible on the announcement, feed, result or private management view. Reuse the selected player, game, event, season or room; do not ask for an ID again when the feature already has a verified target. Give unfamiliar users an entry point and experienced users the equivalent slash shortcut. Keep simple lookups and one-step operations simple: a website link, coin flip or timestamp does not need a dashboard.

| Surface            | Use when                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Slash command      | Durable entry, direct shortcut, explicit operational procedure or precise options.                                        |
| Button             | One clear next action, navigation or deliberate confirmation; link buttons for real channel/website destinations.         |
| String select      | Bounded discrete choices, not arbitrary user input; page or search rather than silently truncating valid options.         |
| Native user select | Discord member choice; validate selected IDs and domain eligibility on the server.                                        |
| Modal              | Editing several text fields, or a value needing validation; open before deferring.                                        |
| Autocomplete       | Searchable existing slash options, stable identity choices and context-specific suggestions; validate again on execution. |
| User context menu  | Target a real Discord user directly (Apps menu), not a fictional slash command.                                           |

Show human-readable current state, selected target, available actions, and any reason a normal action is unavailable. Use a short hierarchy and explicit labels, not emoji alone, internal enums or colours alone. Keep common actions reachable on mobile; avoid wide text, repeated steps, needless confirmations and menus full of unrelated options. Offer Back for nested views, Cancel for proposals, Refresh when state may have changed, and a known command to reopen after expiry or restart. Remove or disable obsolete controls when editing the message; never rely on disabled controls as authorisation.

## Architecture and routing

Commands and panels are thin adapters to existing typed operations and authoritative services. Do not manufacture a slash interaction to invoke another command or fork business rules into a UI handler. Retain feature-specific collectors, reactions and established commands where they work.

- `src/commands/CommandInterface.ts` defines command and component handlers. `src/commands/CommandHandler.ts` registers instances and admits operations through recovery and interaction guards; `src/commands/CommandContexts.ts` defines actual application-command types and guild/DM context.
- `src/util/InteractionRoutes.ts` resolves exact routes or colon-delimited prefixes under a unique `ux:<family>:` namespace. Declare each action in the corresponding button, string select, user select or modal route list. Duplicate/overlapping routes fail closed. Legacy routing and scenario collectors have their own contracts; do not capture their IDs. Only explicitly registered independent event routes bypass normal-game recovery admission.
- `src/util/OwnedInteractionSessions.ts` supplies typed, bounded, expiring state (default 512 entries, 15 minutes), bound to user, guild and channel. Use create/get for views, consume for single-use confirmations and allowNavigation for session-bound throttling. `parseInteractionId` accepts action plus opaque 24-hex token, not durable lifecycle IDs. Add message binding and revision checks when necessary; a token is not proof of permission.
- Durable public entry controls should identify the original lifecycle or resource, then open a freshly authorised view. Transient private state is not restart persistence. Unknown new routes return stale-control guidance; expired actions must not silently adopt the latest target.
- Revalidate caller role, channel, guild, ownership, target and current domain eligibility on each operation, including autocomplete and modal submission. A display filter is not an execution permission. Use exact target + current revision and consume confirmation before the first awaited mutation. Coordinate races with the owning service's transaction, gate or serialization, not a parallel UI lock.

## Acknowledgement, limits and privacy

Discord.js 14.18.0: five action rows, five buttons per button row, one select per select row, 25 string options and 100-character custom IDs. Bound embed descriptions (4096), fields (1024 each, 25 max), aggregate embed text (6000 per message) and autocomplete suggestions (25). Account for the command builder size guard (8000 aggregate, warning at 7000). Page large results with stable identity values and meaningful labels; never select by mutable list position.

Acknowledge within Discord's interaction deadline (three seconds); open a modal as the initial acknowledgement, otherwise reply/deferReply or update/deferUpdate as appropriate. Do not reply twice. Keep a cancelled modal's parent view usable; consume a confirmation when submitted, not merely when opening the modal. Use private responses for application answers, player editors, moderation evidence and personal management views. Suppress unrequested mentions and escape identifiers. Keep the central input and rate limits; only validated owned navigation can use the dedicated throttle. Never log raw sensitive modal text.

Message and feed refresh must include components, not just embed text, when state changes. Keep durable delivery/recovery markers intact. Distinguish a saved mutation from successful Discord delivery, partial outcomes from complete success, unknown evidence from absence. If response delivery fails after mutation, check current state rather than replaying it. Do not delete possibly committed resources after an uncertain database write. Technical recovery and repair remain explicit evidence-based procedures with their original confirmations; see [recovery](navigation/recovery-and-feeds.md).

## Verified examples

### Temporary voice channels

`src/commands/VcCommand.ts`, `src/commands/VcInteractionPanel.ts` and `src/commands/VcCreation.ts` expose /vc manage alongside existing shortcuts. The panel uses native member selection for invite/remove (up to ten), a limit modal, lock/unlock, refresh and exact-channel delete confirmation. `src/logic/TempVoiceChannelManager.ts` owns the stored record, timers, ownership serialization and exact resource deletion. Private room permissions concern connection; do not confuse room ownership with standalone event side rooms. Reopen using /vc manage rather than retaining transient tokens.

### Normal Friendly Wars

`src/commands/RegisteredCommand.ts` owns the `ux:fw:` routes. `src/logic/gameFeed/NormalGameFeedControls.ts` builds normalGamePanelRow and normalGameFeedControls, binding the current lifecycle token and providing Game Status & Actions. `src/commands/NormalGamePanel.ts` validates the original lifecycle and configured guild, then renders registration/team status, player or captain actions, organiser next steps and a registration-channel link when appropriate. It delegates generation, start and scenario actions to existing owners. Reopen via /registered or the current feed; stale controls never adopt a later match. Registration and team readiness do not imply a saved result.

### Standalone events and games

`src/commands/EventCommand.ts` exposes /event manage; `src/commands/EventManagementPanel.ts` uses OwnedInteractionSessions and the typed operations in `src/commands/EventAdminOperations.ts`, with team management delegated to `src/commands/EventTeamManagementPanel.ts`. Separate private application answers from public signup posts. Retain event lifecycle, revisions and separate persistence.

At this checkout, `src/commands/EventGameCommand.ts` delegates builder and execution to `src/commands/EventGameCommands.ts` and autocomplete to eventAutocomplete in `src/commands/EventCommandSupport.ts`. `/event-game manage` and verified announcement buttons open `EventGameManagementPanel.ts`, using `OwnedInteractionSessions`, explicit guild/event/game identity and revision checks. Its selection, form, view and operation modules delegate to the same event-game services as slash commands; `EventGameOperations.ts` shares announcement and roster orchestration. Reopen expired sessions through manage, not the current-game default. /event-game registered and lock can default to the latest active game; swap replaces a starter, add can append two late players, pick assigns a guest to a side or the unassigned pool, move has sides/back directions, and start records the actual start separately from voice movement. Check the live builder for required options and exact game targeting. See [event games](navigation/event-games.md) for ownership, delivery recovery and result rules. Do not mix these matches with normal Elo or recovery.

### Discovery and player information

`src/commands/HelpCommand.ts` exposes a stateless private task menu on /help with explicit reference scopes; `src/commands/HelpTopics.ts` owns the task guidance. It checks registered executable paths and current role/context on each selection, displays required options from registered builders, and does not automatically advertise unknown command roots; it does not execute the commands it describes. `src/commands/PlayerContextCommands.ts` provides actual user actions; profile navigation belongs to `src/commands/PlayerNavigation.ts`, with moderation remaining private under its own owner.

## Validation

Test complete ordinary journeys, not just component creation. Cover representative payload limits, valid and invalid state transitions, role loss, foreign targets, stale/expired/replayed controls, wrong guild/channel, restart reopening, partial Discord failure, component refresh and existing slash/legacy compatibility. Choose the risk level from AGENTS.md. Inspect test imports in `tests/run.ts` and registered scopes in `tests/test-scopes.js`; a test file alone is not execution evidence. Use scope: commands for Help and VC regressions, scope: game-lifecycle for normal-game lifecycle, scope: event-registration and scope: event-teams for event operations, scope: event-game for standalone matches, scope: player-information for profiles/history/rankings, scope: moderation for private reviews and punishments, and scope: navi for approved knowledge. Run full offline tests for unscoped coverage, and typecheck/lint/format as applicable. Run the navigation checker and its unit tests for guide changes. Do not start or register the live bot for validation.
