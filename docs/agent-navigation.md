# Agent navigation

Use this map to locate the affected subsystem, not as a list of files to read on every task. Paths below are relative to `src/` unless stated otherwise; filenames without extensions are TypeScript. Models refer to `prisma/schema.prisma`. Test names are relative to `tests/cases/` or `tests/critical/` as indicated, with `.test.ts` omitted. All integration files below are under `tests/integration/`.

## Validation routing

Use `npm run tests:focused -- <scope>` or `node tests/run-tests.js --scope <scope>`. List available scopes with `node tests/run-tests.js --list-scopes`. Listed tests are relevant coverage, not a promise that every file belongs to the named scope; check `tests/run.ts` and scope selectors for inclusion and broaden validation when necessary. Use `npm run tests` for cross-system changes. Database tests use only the authorised isolated runner (see its README).

## Standalone events

### Signup, roster and reserves — scope `event-registration`

- **Entry:** `commands/SignCommand` (/sign up, edit, view, withdraw), `commands/EventCommand` (/event lifecycle, roster, reserves, promote, questions, export). `EventCommandSupport`, `EventPresentation`, `EventSignupReminder` handle shared command support/output.
- **Authority:** `logic/EventService` (metadata, forms, identity, admission, reconciliation, withdrawal/promotion); `EventPolicy` (capacity, deadline, FIFO); `EventTransaction` (transaction/lock); `EventIdentitySync`, `EventDiscordSync` (identity/role reconciliation).
- **Models:** StandaloneEvent, EventSignup, EventGuildState; EventTeamMembership on withdrawal.
- **Reuse/pitfalls:** `EventRequestError`, `EventPresentation` pagination and CSV safety, `database/RegistrationIdentity`. Stable question IDs and form revision/owner consent; guild-scoped current event; one signup per Discord user/event; status is CONFIRMED/RESERVE/WITHDRAWN. Zero/absent capacity is unlimited; closed-event FIFO promotion follows policy, not ad hoc counts. Confirmed but unassigned is not a reserve. Preserve private signup/public organiser boundaries, queued role tokens, and history on finish.
- **Tests:** cases/eventPolicyValidation, eventOperations, eventManualPromotion, eventRegression, eventQuestionReopen, eventReconciliation, eventDeletion, eventSignupReminder, signVisibility; integration/mongoEvents.test.ts, mongoEventCommandWorkflow.test.ts.

### Teams, membership and Discord resources — scope `event-teams`

- **Entry:** `commands/EventCommand` delegates to `EventTeamCommands`, `EventTeamBulkConfirmation`; event voice transfers via /event vc.
- **Authority:** `logic/EventTeamService`, `EventTeamBulkService`; `EventTeamDiscordSync` with `EventTeamDiscordMembership`, `EventTeamDiscordPreflight`, `EventTeamDiscordResources`, `EventTeamDiscordState`; `EventVoiceTransfers`.
- **Models:** EventTeam, EventTeamMembership, EventSignup, StandaloneEvent.
- **Reuse/pitfalls:** `EventTransaction`, `EventRequestError`, `DiscordFailures`. Names use normalised unique keys; use stable team IDs and retain existing Discord resource IDs on renames. One membership per signup/event; distinguish playing/non-playing captains and enforce capacity. Do not conflate removing team membership with withdrawing/reserving a signup. Unfinished drafts restrict normal edits; commit state before side effects and preserve retry tokens/resource ownership.
- **Tests:** cases/eventTeamTransaction, eventTeamBulk, eventTeamDiscordProvisioning, eventOperations, eventPickingOwnership; integration/mongoEventTeams.test.ts, mongoEventTeamDiscord.test.ts.

### Event drafting — scope `event-drafting`

- **Entry:** `commands/EventDraftCommands`, `EventDraftPresentation`, via `EventCommand`; messages route through `interactions/MessageHandler` and `logic/EventPickingOwnership`.
- **Authority:** `logic/EventDraftService`, `EventDraftRules`, `EventDraftDisclosure`, `EventTeamService`.
- **Models:** EventDraft, EventGuildState, EventTeamMembership, EventSignup.
- **Reuse/pitfalls:** `EventTransaction`, `EventPickingOwnership`. Durable run ID, revision, cursor, eligibility and channel ownership must survive restart; reject stale controls. Do not expose undisclosed answers; protect the event draft channel/messages from normal/scenario picking and cleanup. Confirmation, withdrawal and cancellation must preserve valid membership.
- **Tests:** cases/eventDraftRules, eventDraftService, eventDraftPresentation, eventPickingOwnership; integration/mongoEventDrafts.test.ts.

### Event games — scope `event-game`

- **Entry:** `commands/EventGameCommand` (/event-game), `EventGameCommands` (builders/dispatch); check any compatibility dispatch in `EventCommand`.
- **Authority:** `logic/EventGameService` (schedule, sides, lifecycle, results, participants); `EventGameRules`, `EventGameAvailability`, `EventGameDiscord` (announcement/delivery/recovery/reactions), `EventGameReports`.
- **Models:** EventGame and embedded EventGameSide, EventGameDelivery, EventGameAvailability, EventGamePlayerSnapshot, EventGameResult and audit; references standalone event/team/signup snapshots.
- **Reuse/pitfalls:** `util/AnnouncementOptions` natural times and map/class choices, `EventCommandSupport`, `EventRequestError`, `EventTransaction`. Scope by guild/event and match number; preserve request IDs, revisions, delivery ownership/retry state and historical snapshots. Practice/official and multi-team/multi-side games are independent of normal Game/Elo. Unknown reaction readiness is not zero; availability is not actual participation. Do not assume two sides or rewrite history from current team names.
- **Tests:** cases/eventGameRules; integration/mongoEventGames.test.ts. Include command-size tests when altering builders.

## Normal Friendly Wars

### Announcements — scope `announcements`

- **Entry:** `commands/AnnouncementCommand`, `GameRequestCommand`; shared time/class/map options in `util/AnnouncementOptions`, `TimestampUtil`.
- **Authority:** `logic/CurrentGameManager`, `MapVoteManager`, `MinerushVoteManager`, `ModifierSelector`, `gameFeed/` under logic, `scenarios/ScenarioAnnouncementInformation` under logic.
- **State/models:** `database/GameInstance` is active in-memory state; completed Game/GameSettings belong to a Season. SeasonAnnouncement is separate durable season delivery (see seasons).
- **Reuse/pitfalls:** `Channels`, `DiscordUtil`, `GameChannelPreflight`, `SchedulerUtil`, `MatchRecoveryGate`, `EventPickingOwnership`. Check preflight/recovery before side effects, preserve schedule deadlines and cancellation; do not overwrite active game or event-picking ownership. Reuse announcement options for event games without coupling their lifecycle.
- **Tests:** cases/announcementPreflight, announcementModifiers, gameRequestCommand, mapVoteTiming, timestampChoices; critical/schedulerCancelCritical; integration/mongoAnnouncementAck.test.ts (season delivery).

### Normal game lifecycle, teams, scenarios — scope `game-lifecycle`

- **Entry:** `commands/GameCommand`, `RegisterCommand`, `UnregisterCommand`, `TeamCommand`, `CaptainCommand`, `ClassbanCommand`, `WinnerCommand`, `MVPCommand`, `ForfeitCommand`, `CleanUpCommand`, `ScenarioCommand`.
- **Authority:** `database/GameInstance`, `logic/CurrentGameManager`, `logic/teams/` (DraftTeamPickingSession, RandomTeamPickingSession), `RandomTeams`, `GameEndCleanUp`, `logic/Elo`, `database/MatchPersistence` and `prismaClient`. Scenario coordination/routing in `logic/scenarios/` (ScenarioRegistry, ScenarioCoordinator, ScenarioInteractionRouter).
- **Models:** Game, GameParticipation, PlayerStats, EloHistory, Season; in-memory registration/picking state is not standalone event membership.
- **Reuse/pitfalls:** `TeamRoleSync`, `SchedulerUtil`, `DiscordUtil`, `PlanUtil`, `EventPickingOwnership`, `MatchRecoveryGate`. Preserve lifecycle guards, RED/BLUE competition, one active game, roster and team consistency, stale result controls, timed votes, and no-Elo/scenario rating rules. Never duplicate finalisation or reset before confirmed persistence/cleanup; protect event draft messages.
- **Tests:** cases/e2eHappyPath, gameNoElo, winnerCommandConfirm, scenarioFoundation, scenarioImplementations; critical/gameLifecycleTransitions, gameStartGuard, teamGenerationFlows, teamGenerationConcurrency, lateSignupDraft, lifecycleMutationRaces, staleResultControls, twoConsecutiveGames; integration/mongoMatches.test.ts, mongoLifecycleRegression.test.ts.

### Recovery, persistence and repair — scope `recovery`

- **Entry:** `commands/RecoverGameCommand`, `FixGameCommand`, `GameCommand`, `RestartCommand`; startup inspection in `TeamsBot`.
- **Authority:** `logic/ActiveGameRecovery` (validated snapshot/store/coordinator), `DiscordGameRecovery`, `MatchRecoveryGate`, `GameRepair`, `GameEndCleanUp`; `database/MatchPersistence`, `LastGameTeamCorrection`, `prismaClient`.
- **Models:** Game (persistenceFingerprint, cleanupState), GameParticipation, PlayerStats, EloHistory, Season; versioned pending local snapshot (not a Prisma model).
- **Reuse/pitfalls:** `GameInstance`, `CurrentGameManager`, `GameDiagnostics`, `DiscordFailures`. Match ID/fingerprint identifies committed retries; preserve compare-and-swap, atomic match/rating writes, pending cleanup and fail-closed recovery. Do not discard pending snapshots, replay Elo or treat uncertain commits as absent. Event draft markers are not normal recovery evidence.
- **Tests:** critical/activeGameRecovery, activeGameRecoveryProcesses, discordGameRecovery, matchPersistenceAtomic, recoveryAndDiscordIntegrity, fixGame, lastGameTeamCorrection; integration/mongoRecovery.test.ts, mongoRepairedMatch.test.ts, mongoAdversarialRegression.test.ts. See docs/operations.md and docs/fix-game.md.

## Shared services

### Navi — scope `navi` (legacy command `tests:navi`)

- **Entry:** `commands/AskCommand`, `interactions/AiMentionHandler`.
- **Authority:** `ai/AiRequestService` (caller admission/identity), `AiAssistant` (answer flow), `AiPrompt`, `AiTools` (authorised reads), `AiAutoReads`, `Knowledge`, `AiChannelPolicy`, `AiProviderSelection`, `AiHttp`, provider clients. Rankings/archives in `StatisticalRankings`, `TournamentArchive`, `TournamentMatchSearch`; approved content under docs/ai/.
- **Models:** reads Player, PlayerStats, Game, GameParticipation, EloHistory, Season through existing helpers; no separate Navi persistence model.
- **Reuse/pitfalls:** `AiPlayerReferences`, `DiscordAnswer`, `NaviTrace`, `logic/PlayerCareerStats`. Resolve identity/organiser privileges from trusted Discord context, reauthorise tools, keep access read-only and private data gated. Never trust model-supplied roles or URLs; distinguish verified records, unknown facts, official Elo and unofficial rankings. Mock providers/network in tests.
- **Tests:** cases/aiAssistant, aiAnswerQuality, aiAskImprovements, aiOrganiserCopilot, aiPlayerReferences, aiProviders, aiMention, askDms, askVisibility, naviPrompt, naviRankings, naviProductionQuality; integration/mongoNaviRankings.test.ts. See docs/ai-assistant.md.

### Player registration and identity — scope `player-registration`

- **Entry:** `commands/RegisterCommand`, `UnregisterCommand`, `MassRegisterCommand`, `PlayerCommand`, `VerifyCommand`, `UsernameCommand`, `NameHistoryCommand`; event signup also calls `EventService.identity`.
- **Authority:** `database/RegistrationIdentity`, `prismaClient`, `DatabaseNameHistory`; `api/MojangAPI`, `MinecraftNameHistoryAPI`, `logic/VerifyIGN`, `EventIdentitySync`.
- **Models:** Player (unique Discord snowflake, Minecraft UUID accounts, primary account, latestIGN), PlayerStats, Profile, EventSignup identity snapshots.
- **Reuse/pitfalls:** `PrismaUtils`, `AutoNickname`, `RegistrationMilestones`, `DiscordFailures`. UUID ownership, not mutable IGN, identifies a Minecraft account; distinguish lookup failure from nonexistence. Preserve transaction/overlap safeguards and synchronisation with event registration; don't rewrite historical participation identities.
- **Tests:** critical/registerCritical, registrationOptimisations, identityMutationSafety, minecraftLookupStatus; cases/eventIdentitySync, minecraftNameHistory, unregisterRoleCleanup, playerRemoveRoleCleanup; integration/mongoIdentity.test.ts, mongoIdentityOverlap.test.ts, mongoRegistrationCommands.test.ts.

### Statistics, history and titles — full offline suite; no dedicated scope yet

- **Entry:** `commands/StatsCommand`, `LeaderboardsCommand`, `HistoryCommand`, `PerformanceCommand`, `ProfileCommand`, `TitleCommand`, `TitlesCommand`, `TierListCommand`.
- **Authority:** `logic/PlayerCareerStats`, `logic/matchHistory/MatchHistory`, `logic/Elo`, `util/EloUtil`, `logic/TitleService`, `TitleHistory`, `database/TitlePersistence`, `logic/tierList/`.
- **Models:** PlayerStats, Player, Game, GameParticipation, EloHistory, Season, Profile.
- **Reuse/pitfalls:** `PrismaUtils`, `SeasonService`, `MatchHistoryPresentation` (under logic/matchHistory), `ai/StatisticalRankings` for Navi-specific rankings. Respect finished/rated/season filters and legacy nulls; don't mix event matches into normal history, or career totals with season rankings. Mutations to Elo/title persistence require comprehensive validation.
- **Tests:** cases/statsCommand, historyCommand, historyLifecycle, eloUtilBreakdown, titleCommands, titleHistory, titleIntegration, tierList, winStreakAppliedOnCurrentWin; critical/leaderboardMemory, matchPersistenceAtomic.

### Seasons and recaps — full offline suite; `announcements` for delivery coverage

- **Entry:** `commands/SeasonCommand`, `SeasonRecapCommand`, `WrappedCommand`.
- **Authority:** `database/SeasonService`, `SeasonActivation`, `logic/seasonRecap/SeasonRecap`, `PersonalSeasonWrapped`, `logic/TitleService`.
- **Models:** Season (lifecycle state/token/successor), SeasonAnnouncement (durable delivery), Game, PlayerStats, EloHistory.
- **Reuse/pitfalls:** `SchedulerUtil`, `TitlePersistence`, `MatchRecoveryGate`. Preserve ranked vs other season types, active-season lifecycle, rollover/idempotency, and delivery acknowledgement. Don't infer active season solely from config or double-apply titles/recaps.
- **Tests:** cases/seasonLifecycle, seasonAnnouncements, seasonRecap, personalSeasonWrapped, wrappedCommand; integration/mongoSeasons.test.ts, mongoAnnouncementAck.test.ts.

### Discord interactions and command registration — scope `commands`

- **Entry:** `TeamsBot`, `commands/CommandHandler`, `CommandInterface`, `CommandContexts`, `interactions/MessageHandler`, `ReactionHandler`, `VoiceChannelHandler`, `AiMentionHandler`.
- **Authority:** `CommandHandler` dispatch/registration, `commands/CommandSize`, `util/InteractionGuard`, `PermissionsUtil`, `DiscordUtil`, `DiscordFailures`, `MessageSafetyUtil`, `CommandAuditLog`, `Channels`, `ConfigManager`; subsystem services own business rules. Scenario and event routers own their respective controls/messages.
- **Models:** no general interaction model; relevant subsystem models and TemporaryVoiceChannel for temporary voice resources (`logic/TempVoiceChannelManager`).
- **Reuse/pitfalls:** keep command names and routing aligned; aggregate command size warning 7,000/hard limit 8,000 in both registration scopes; preserve guild/DM contexts, private responses, interaction acknowledgement and single-use/owner checks. Don't use real REST registration as validation; mock Discord. Use `withResponse` and `MessageFlags.Ephemeral`, not deprecated reply options.
- **Tests:** cases/commandSize, interactionGuard, basicCommands, helpCommand, commandAuditLog, discordUtilMoveToVC, discordRateLimitLog, vcCommand; critical/followupReliability, singleUseOperations, voiceTransferPerformance, targetedReliability.

## Shared test and validation infrastructure

- `tests/run-tests.js` bundles the offline entry; `tests/run.ts` imports full-suite tests. `tests/test-scopes.js` selects imports from that entry before bundling; check the current registry and runner before use.
- `tests/framework/test.ts`, `mocks.ts`, `offlinePrisma.ts`, `offlineEnvironment.ts`, `virtualTimers.ts` provide deterministic test infrastructure. Event fixtures: `eventDraftDiscordFixture.ts`, `eventTeamDiscordFixture.ts`. Register new tests in the actual relevant entry/scope; check `tests/critical/testRunnerIntegrity.test.ts` when altering runners.
- `tests/integration/run-mongo.js`, `mongoGuard.ts` and the integration README define isolated database validation. Use the documented runner, never an existing database. See `tooling/validation/README.md` for package scripts and coordinate generated client/build/cache ownership in parallel work.
