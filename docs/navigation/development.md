# Development, startup and testing navigation

Start with [AGENTS.md](../../AGENTS.md) for risk/parallel rules and [agent navigation](../agent-navigation.md) for feature ownership. This guide routes infrastructure tasks; source, schema and runner selectors take precedence over documentation. Do not start the application to inspect it.

## Startup and configuration

| Search / symptom                                     | First read and authority                                                                  | Deeper investigation                                                                                                                               |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing configuration, roles, dev guild              | `src/ConfigManager.ts`: `Config`, `getConfig`, `writeConfig`                              | `config.sample.json`, `env.sample`; `src/util/PermissionsUtil.ts`, `src/Channels.ts`                                                               |
| Login, readiness, gateway intents                    | `src/main.ts` → `src/TeamsBot.ts`: constructor, `start`                                   | `attachGlobalGuards`, `src/util/DiscordRateLimitLog.ts`                                                                                            |
| Missing slash command, buttons, modals, autocomplete | `src/commands/CommandHandler.ts`: `loadCommands`, `registerCommands`, `handleInteraction` | `src/commands/CommandInterface.ts` (interface `Command`), `CommandContexts.ts`, `CommandSize.ts` in same directory; `src/util/InteractionGuard.ts` |
| Restart, pending game, missing feed                  | `src/TeamsBot.ts`: `restorePendingActiveGame`, `fetchRecoveryMessage`                     | `src/logic/MatchRecoveryGate.ts`, `ActiveGameRecovery.ts`, `EventPickingOwnership.ts`; see [recovery and feeds](recovery-and-feeds.md)             |
| Database, transaction, client generation             | `src/database/prismaClient.ts`, `prisma/schema.prisma`                                    | `src/database/MatchPersistence.ts`, `src/util/PrismaUtils.ts`, subsystem transaction owner; `tooling/validation/prisma-client.cjs`                 |
| Heartbeat, Discord errors, diagnostics               | `src/util/Logger.ts`, `MaintenanceLoggingUtil.ts` in same directory                       | `src/util/DiscordRateLimitLog.ts`, `src/logic/GameDiagnostics.ts` (`formatGameDiagnostics`)                                                        |

**Configuration ownership:** `TeamsBot.ts` imports `dotenv/config`; `ConfigManager.ts` statically imports ignored root `config.json` and caches it. `Config` is a TypeScript contract, not a comprehensive runtime validator. Add settings to the type, defaults/consumer validation and `config.sample.json`; document environment keys in `env.sample`. Login uses `BOT_TOKEN`, registration uses `APP_ID`, Prisma reads `DATABASE_URL`. Never inspect or print live values. AI defaults/settings are in `src/ai/AiConfig.ts` (`getAiSettings`); tier-list/Ollama defaults in ConfigManager. `RoleCommand` calls `writeConfig` (writes runtime JSON and replaces cached object); `PermissionsUtil.config` captures a reference. Do not assume hot reload: esbuild bundles the imported JSON. CI copies the sample to runtime configuration.

### Execution flow

1. `main.ts` installs source-map support, constructs TeamsBot and calls `start`. Constructor marks both recovery gates unchecked/starting; builds Discord Client with guild/message/poll/content/member/voice/DM intents and channel/message partials, REST diagnostics, handlers and global guards.
2. `start` installs listeners and calls login. On ready, console output is redirected to Winston (console + daily rotating files under `logs/`, 14-day retention). `MatchRecoveryGate.inspectPending` checks persisted games with pending cleanup; `Channels.initChannels` fetches configured channel references.
3. Verify durable event picking ownership and recover its display; then restore pending normal game snapshot and re-fetch recorded announcement references. Failed channel/snapshot recovery blocks normal lifecycle; unverified event ownership requires a successful picking-time check. Never infer results, replay pings or recreate missing messages here; timers/votes may remain paused.
4. Load command registry, serialize and validate payload sizes before REST registration. Dev clears globals then registers dev guild; prod registers globals then clears dev guild. Recover temporary VC records via `vcCommand.manager.recoverActiveChannels`.
5. Start heartbeat/event reconciliation, check punishment expiry, initialize season lifecycle. An uncaught earlier ready-step failure can prevent later initialization; registration itself catches errors.
6. Runtime `interactionCreate` → CommandHandler. Message routing acquires recovery operation, handles captain-plan DMs, filters dev guild, routes event picking before Navi, tier list and normal draft; releases gate in finally. Member join triggers event role sync; departure handles team departure; message deletion removes leaderboard/history sessions. Constructing MessageHandler/ReactionHandler/VoiceChannelHandler is not equivalent to wiring their methods: trace actual listeners in `TeamsBot.start`.

### Persistence and scheduled work

One module-level extended `prismaClient` is shared; no explicit connect/disconnect lifecycle in the bot startup. Prisma connects on demand. Extensions include player identity lookups, current-season stats and `game.saveGameFromInstance` delegating to atomic `persistCompletedMatch`. Reuse transaction owners, not new clients or legacy identity helpers for new mutation paths. The integration worker explicitly disconnects the client; schema generation does not require database access.

| Operation                    | Owner / timing                                                                                                                       | Relevant offline regression                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Event Discord reconciliation | `src/logic/EventDiscordSync.ts` — `startEventDiscordSync`, immediate + 60s unref interval; per-guild guard                           | `cases/eventReconciliation` (recovery, event-registration, event-teams)            |
| Season rollover/outbox       | `src/database/SeasonService.ts` — `initialize`, serialized maintenance, 15-minute interval and deadline timer                        | `cases/seasonLifecycle` (all), `cases/seasonAnnouncements` (announcements)         |
| Temporary VC expiry          | `src/logic/TempVoiceChannelManager.ts` — `recoverActiveChannels`, `schedule`                                                         | `cases/vcCommand` (commands, game-lifecycle)                                       |
| Punishment expiry            | `src/util/PrismaUtils.ts` — `updatePunishmentsForExpiry` at startup and registration/punished commands, not a daily startup interval | `critical/punishmentExpiry` (all)                                                  |
| Heartbeat / game timers      | `src/util/MaintenanceLoggingUtil.ts` — half-hour heartbeat; `src/util/SchedulerUtil.ts` — `Scheduler.schedule/cancel`                | `critical/schedulerCancelCritical` (announcements, game-lifecycle; scheduler only) |

Test paths in tables use `tests/` + listed name + `.test.ts`.

## Offline test routing

`tests/run-tests.js` parses arguments → `tests/test-scopes.js` filters ordered standalone imports from `tests/run.ts` by module basename → esbuild bundles selected modules → `tests/watch-tests.js` executes a fresh Node child in unique `dist/tests/run-*` directory and removes it in finally. Recovery process tests also bundle `tests/integration/activeGameRecoveryWorker.ts` (offline worker despite location). No individual test-name filter. Use `node tests/run-tests.js --list-scopes`, then `npm run tests:focused -- <scope>`.

| Actual scope          | Representative registered module basenames (not exhaustive)                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `event-game`          | `eventGameRules`, `eventGameIdentity`, `commandSize`                                                    |
| `event-registration`  | `eventOperations`, `eventIdentitySync`, `signVisibility`                                                |
| `event-teams`         | `eventTeamTransaction`, `eventTeamDiscordProvisioning`                                                  |
| `event-drafting`      | `eventDraftService`, `eventDraftPresentation`, `eventPickingOwnership`                                  |
| `navi`                | `aiProviders`, `aiAssistant`, `shotbowKnowledge`                                                        |
| `player-registration` | `registerCritical`, `identityMutationSafety`, `minecraftNameHistory`                                    |
| `announcements`       | `announcementPreflight`, `mapVoteTiming`, `seasonAnnouncements`                                         |
| `game-lifecycle`      | `teamGenerationConcurrency`, `lifecycleMutationRaces`, `scenarioFoundation`                             |
| `recovery`            | `activeGameRecoveryProcesses`, `matchPersistenceAtomic`, `mongoIntegrationSafety`                       |
| `commands`            | `basicCommands`, `commandSize`, `interactionGuard`, `followupReliability`                               |
| `player-information`  | `profileCommand`, `statsCommand`, `historyCommand`, `leaderboardMemory`, leaderboard interaction review |
| `moderation`          | `modCheckCommand`, `punishExpungeCommand`, `punishmentExpiry`, cross-system release review              |
| `runner`              | `testRunnerIntegrity`                                                                                   |
| `all` (default)       | Every registered module, including remaining unscoped and cross-system regressions.                     |

For exact inclusion without bundling, from root:

```sh
node -e "const s=require('./tests/test-scopes'); console.log(s.selectSource(require('fs').readFileSync('tests/run.ts','utf8'),'commands').modules.join('\n'))"
```

Ordinary `tests/cases/*.test.ts` and `tests/critical/*.test.ts` must be registered; `testRunnerIntegrity` checks this and selected scope membership. The `tests/temporary/` investigations and integration workers are intentionally separate. The dated leaderboard/lifecycle/cross-system review modules remain registered: their ownership is player-information, game-lifecycle and recovery/moderation respectively, not disposable temporary tests. Rating calculation and no-Elo start checks run in game-lifecycle; winner and delayed-ban adapter checks also run in commands; escaping checks run in commands.

Prefer shared route/session guard tests, service-level business rules, representative adapter dispatch/parity, full user journeys, and targeted failure/race tests rather than repeating a service invariant for every control. Offline tests cannot establish desktop/mobile usability or actual Discord delivery; inspect those manually only with explicit authorisation.

For Discord workflows, use the [interaction design guide](../discord-interaction-design.md) to exercise complete journeys, stale and foreign actions, reopen paths, and partial outcomes in addition to payload limits. Help regressions are in the commands scope; spectating and the direct website link require the full offline suite.

New tests use `test` from `tests/framework/test.ts`, `assert/assertEqual` from `assert.ts`. Prefer existing relevant `tests/cases/` feature file or `tests/critical/` invariant regression. Register a new module with a standalone side-effect import in `tests/run.ts` after both guards; ensure basename matches intended selectors (coordinate registry changes with owner). Mere file presence is not registration. `runAll` runs serially except explicitly independent `isolatedProcessGroup` lanes; real 5s watchdog stops scheduling on timeout. Assertions/guard failures remain recorded even when caught.

## Test recipes and fixtures

| Task                  | Start with / reusable pattern                                                                                                                                                                   | Regression example                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Offline command       | `tests/framework/mocks.ts`: `FakeGuild`, `FakeGuildMember`, `createChatInputInteraction`; execute command directly; inspect `replies`, restore mocks in finally                                 | `tests/cases/basicCommands.test.ts` (commands)                                                                               |
| Embeds/components     | Serialize captured builders via `toJSON()`; verify state, field/page/component limits, flags, mention safety; button factory `createButtonInteraction` needs extra stubs for captured responses | `tests/cases/helpCommand.test.ts` (commands), `eventDraftPresentation.test.ts` (event-drafting)                              |
| Permissions           | Fake guild/member roles and channel context; test denied and allowed callers, stale/foreign controls, no side effects on denial; `PermissionsUtil`, `InteractionGuard`                          | `tests/cases/interactionGuard.test.ts` (commands), `signVisibility.test.ts` (commands, event-registration)                   |
| Concurrent mutations  | Defer mocked I/O to force conflicting operations; assert both outcomes and durable/Discord state; avoid parallel suites sharing globals                                                         | `tests/critical/teamGenerationConcurrency.test.ts`, `lifecycleMutationRaces.test.ts` (game-lifecycle)                        |
| Timed operations      | `tests/framework/virtualTimers.ts`: `virtualTimerTest`, `withVirtualTimers` (Date.now/timeouts, fully mocked I/O); `timers.ts`: `withImmediateTimers` collapses waits, not real deadline proof  | `tests/cases/eventTeamTransaction.test.ts` (event-teams, recovery), `mapVoteTiming.test.ts` (announcements, game-lifecycle)  |
| Recovery              | Use snapshot/store fixtures and mock Discord fetch/cleanup; test unknown commit, stale revision, repeat retry; process recovery uses real deadlines                                             | `tests/critical/activeGameRecovery.test.ts`, `activeGameRecoveryProcesses.test.ts`, `discordGameRecovery.test.ts` (recovery) |
| Database transactions | Inject transaction/delegate fakes; verify rollback, repeat, conflicting writes and acknowledgement loss; use isolated integration for actual Mongo semantics                                    | `tests/critical/matchPersistenceAtomic.test.ts` (recovery), `tests/integration/mongoMatches.test.ts`                         |

`tests/framework/offlineEnvironment.ts` sets unreachable local database URLs and rejects unmocked fetch. `offlinePrisma.ts` supplies narrow player lookup failure and no-active-event-draft defaults, **not** a general in-memory database; stub every touched delegate. Reuse `createEventDiscordFixture` in `eventTeamDiscordFixture.ts`, `createEventDraftDiscordFixture` in `eventDraftDiscordFixture.ts`, and `reviewedKnowledge` in `knowledgeFixture.ts` (all in framework). Restore singleton state, timers and patched methods; do not mock away the invariant being tested.

## Validation, generated files and CI

See [validation README](../../tooling/validation/README.md) and [workflow timing](../agent-workflow-timing.md). Read package scripts before running; never execute operational scripts.

- Docs only: `npm run format:changed -- docs/navigation/development.md`, run `node tooling/validation/navigation.cjs`, verify shorthand/symbols and inspect scoped diff. No routine typecheck/build/tests. For command builders run `commands` or `event-game` (both include command-size regression, 7000 warning/8000 hard limit).
- `tooling/validation/validate.cjs` + `changed-files.cjs`: explicit paths constrain lint/format; Git selection includes staged, unstaged, untracked and may widen. `check:changed` still checks all TypeScript; lint has no cache. `format:changed` checks by default; only explicit `--write` mutates.
- `shared.cjs` owns ignored `node_modules/.cache/teams-validation`; typecheck caches compiler state keyed by config, lock/manifests and schema. `prisma-client.cjs` fingerprints generated `node_modules/.prisma/client` with `prisma-client.json` stamp. `build` regenerates then bundles; `build:dev` verifies before/after writing `dist/main.js` and map. Coordinate shared caches and outputs.
- `tests:navi` selects navi; `tests:fast` is misleadingly named (full suite). `tests:watch` uses incremental bundling, fresh children; `--watch-check` builds twice then executes once, `--verbose` prints successes. `tests:tooling` runs Node tests for changed-file and performance helpers. `tooling/performance/measure.cjs` records JSON timings in `.runtime/performance` or explicit output dir; use unique session directories, not shared benchmark caches.
- `.github/workflows/ci.yml`: Windows, Node 22, npm ci, sample config, format, uncached ESLint/typecheck, generation/build, all offline and tooling tests, navigation checker and its Node tests; no real Mongo run. Node 18 advertised in package/agent instructions and esbuild target is not the CI dependency baseline (locked sharp/rimraf need newer Node).

## Integration boundary

Read [integration README](../../tests/integration/README.md) first. `tests/integration/run-mongo.js` → `mongoTarget.js` / `mongoGuard.ts` → `mongoWorker.ts`; unique temporary database, real schema and transaction probe, external network guards, verified cleanup. Use only authorised dedicated cluster via runner, never direct worker or manual schema push. `mongoFixtures.ts` exports `db`, `test`, `eventTeamTest`, `season`, `player`, `barrier`, assertions. Register integration modules in worker imports; partition membership is the registration function, not filename (even `mongoEventGames.test.ts` uses `eventTeamTest`). README's partition labels are shorthand: `core` and `event-teams` are complementary; both needed for full regular coverage. Exploratory is separate. No live testing for documentation changes.
