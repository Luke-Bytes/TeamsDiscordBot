# Slash-command navigation

Start at `src/commands/CommandHandler.ts` → `loadCommands` (the registry), then the builder and `execute` in the indicated handler. All handler names below expand to `src/commands/<name>.ts`; delegated services are normally in `src/logic/`, persistence in `src/database/`, helpers in `src/util/`. Group headings link to the deeper guide. Names are from registered builders, not filenames. Group rows for /event are one command, not aliases. EventCommand.execute also accepts stale /event game definitions during propagation and delegates to executeEventGame; use /event-game for current builders.

**Context:** G = guild-only via `CommandContexts.ts`; O = guild-only organiser-authorised; D = guild or direct bot DM registration, not blanket permission. Additional checks are in handlers; a context restriction is not authorisation. Where a row says role/channel checks, inspect both execute and component handlers.

**Validation:** letters are registered scopes for `npm run tests:focused -- <scope>`: C = `commands`, A = `announcements`, L = `game-lifecycle`, R = `recovery`, P = `player-registration`, ER = `event-registration`, ET = `event-teams`, ED = `event-drafting`, EG = `event-game`, N = `navi`, PI = `player-information`, M = `moderation`. F = full offline `npm run tests`. These are routing recommendations, not claims of dedicated coverage for every command; C includes builder/dispatch regressions. See `tests/run.ts` and `tests/test-scopes.js` for actual inclusion.

## Standalone events — [registration/teams](event-registration-teams.md), [event games](event-games.md)

| Command            | Handler                               | Delegation / subcommands                                                                                                                                                                                                                                         | Context; scope |
| ------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| /event             | EventCommand                          | create/edit/view/preview/open/close/reopen/finish/list/manage/signup-post/roster/reserves/promote/delete/export/response/responses/stats/remind; question add/edit/remove/move → EventService; team, draft, vc groups below                                      | O; ER          |
| /event (team)      | EventTeamCommands (via EventCommand)  | create/edit/captain/assign/bulk-assign/transfer/remove/delete/list/confirm/sync → EventTeamService, EventTeamBulkService, EventTeamDiscordSync                                                                                                                   | O; ET          |
| /event (draft, vc) | EventDraftCommands (via EventCommand) | draft start/status/cancel → EventDraftService, TeamCommand.startEventDraft; vc start/end → EventVoiceTransfers                                                                                                                                                   | O; ED, ET      |
| /event-game        | EventGameCommand                      | EventGameCommands: manage/announce/sides/rooms/publish/recover/resolve-delivery/registered/lock/swap/add/pick/close/cancel-availability/start/move/result/classify/participants/view/history/export/stats → EventGameService, EventGameDiscord, EventGameReports | O; EG          |
| /sign              | SignCommand                           | up/edit/view/withdraw → EventService, EventTeamService, EventDiscordSync; sign\_ form sessions                                                                                                                                                                   | G; ER          |

## Normal games — [normal games](normal-games.md), [scenarios](scenarios.md), [recovery/feeds](recovery-and-feeds.md)

| Command          | Handler             | Delegation / subcommands                                                                                                                                                                         | Context; scope                            |
| ---------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| /announce        | AnnouncementCommand | start/check/cancel → CurrentGameManager, gameFeed, AnnouncementOptions; vote controls                                                                                                            | O; A                                      |
| /game-request    | GameRequestCommand  | AnnouncementOptions, time/map/class autocomplete; separate request output                                                                                                                        | D; A                                      |
| /game            | GameCommand         | start/end/shutdown/diagnostics → CurrentGameManager, GameEndCleanUp; scenario guide/status/start/resume/open/pool/report-class/cancel → logic/scenarios/                                         | G; mutation O, scenario-specific gates; L |
| /team            | TeamCommand         | generate/reset/list/scenario-fallback/cancel → GameInstance, logic/teams/, scenario sessions                                                                                                     | G; organiser mutations; L                 |
| /captain         | CaptainCommand      | set/randomise → TeamCommand, AutoCaptainSelector                                                                                                                                                 | O; L                                      |
| /captainnominate | CaptainNominate     | nomination and organiser set button → active game                                                                                                                                                | G; L                                      |
| /registered      | RegisteredCommand   | RegisteredGameFeed.registeredPlayersEmbed → NormalGamePanel, lifecycle-bound Game Status & Actions                                                                                               | G; L, C                                   |
| /player          | PlayerCommand       | move/add/remove/replace → CurrentGameManager, GameInstance, CaptainPlanDMManager                                                                                                                 | O; L                                      |
| /need            | NeedCommand         | team recruitment → TeamCommand, CaptainPlanDMManager; need: button                                                                                                                               | G; team/organiser checks; L, C            |
| /missing         | MissingCommand      | normal team chat → checkMissingPlayersInVC; event team/side chat → EventGameAttendance                                                                                                           | G; C                                      |
| /teamless        | TeamlessCommand     | GameInstance                                                                                                                                                                                     | G; C                                      |
| /plan            | PlanCommand         | make; confirm/randomise/reset → active team plan                                                                                                                                                 | G; captain/organiser + team chat; L       |
| /class           | ClassbanCommand     | ban/bans → CurrentGameManager; captain/team ban ownership                                                                                                                                        | G; L                                      |
| /mvp             | MVPCommand          | vote → CurrentGameManager, Elo                                                                                                                                                                   | G; team/channel checks; L                 |
| /winner          | WinnerCommand       | set → CurrentGameManager; confirmation                                                                                                                                                           | O; L                                      |
| /forfeit         | ForfeitCommand      | captain confirmation → CurrentGameManager                                                                                                                                                        | G; L                                      |
| /cleanup         | CleanUpCommand      | force option → GameEndCleanUp                                                                                                                                                                    | O; ManageGuild default; L, C              |
| /recover-game    | RecoverGameCommand  | DiscordGameRecovery, ActiveGameRecovery, RecoveredGameFeed                                                                                                                                       | O; R                                      |
| /fix-game        | FixGameCommand      | FixGamePresentation builder; GameRepair: inspect/finalise/unfinalise/clear-session/repair-draft/draft-pick/start/restore-prestart/add-mvp-vote/reset-mvp/reset-captain-bans/organiser-ban/no-elo | O; R, L                                   |
| /restart         | RestartCommand      | preservegame option; ActiveGameRecovery                                                                                                                                                          | O; R                                      |
| /debug-scenario  | ScenarioCommand     | game-playing/game-announce/game-prepare → GameInstance                                                                                                                                           | G; debug-only; L                          |

## Identity and moderation — [players/moderation](players-and-moderation.md)

| Command       | Handler             | Delegation / subcommands                                                               | Context; scope                      |
| ------------- | ------------------- | -------------------------------------------------------------------------------------- | ----------------------------------- |
| /register     | RegisterCommand     | RegistrationIdentity, CurrentGameManager; registration button/modal                    | G; channel and other-user checks; P |
| /unregister   | UnregisterCommand   | CurrentGameManager; registration removal button                                        | G; channel and other-user checks; P |
| /massregister | MassRegisterCommand | RegistrationIdentity, draft/scenario registration                                      | O; P                                |
| /igns         | IgnsCommand         | PrismaUtils; account associations                                                      | G; P                                |
| /username     | UsernameCommand     | update → EventIdentitySync; owner-bound ux:identity: confirmation                      | O; P                                |
| /name         | NameHistoryCommand  | history → MojangAPI, MinecraftNameHistoryAPI                                           | D; P                                |
| /verify       | VerifyCommand       | igns → VerifyIGN                                                                       | O; F                                |
| /nickname     | NicknameCommand     | self vs other user; nickname controls                                                  | G; P                                |
| /punish       | PunishCommand       | add/remove/expunge → Prisma; expunge select                                            | O; M                                |
| /punished     | PunishedCommand     | PrismaUtils, punishment records                                                        | G; F                                |
| /modcheck     | ModCheckCommand     | ModerationIssues, ModerationReview, VerifyIGN, name history; ModerationPunishmentPanel | G; role checks; M                   |

## Statistics, seasons and profiles — [statistics/seasons](statistics-and-seasons.md)

| Command        | Handler             | Delegation / subcommands                                                                                      | Context; scope              |
| -------------- | ------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------- |
| /stats         | StatsCommand        | SeasonService, PrismaUtils                                                                                    | D; PI                       |
| /leaderboards  | LeaderboardsCommand | SeasonService; owner-bound paging                                                                             | D; PI                       |
| /history       | HistoryCommand      | loadMatchHistory, MatchHistoryPresentation; paging                                                            | D; PI, L                    |
| /performance   | PerformanceCommand  | Prisma, process diagnostics                                                                                   | G; F                        |
| /profile       | ProfileCommand      | Prisma, TitleStore; PlayerNavigation                                                                          | D; PI                       |
| /profilecreate | ProfileEditCommand  | Prisma, TitleStore; button/select/modal editor                                                                | D; botCommands in guild; PI |
| /titles        | TitlesCommand       | title catalogue                                                                                               | D; PI                       |
| /title         | TitleCommand        | TitlePersistence; add/remove select controls                                                                  | G; role check; PI           |
| /tierlist      | TierListCommand     | start/next/show/undo/skip/rereview/final/reset → TierListEventManager, OllamaTierJudge, TierListImageRenderer | O; C                        |
| /season        | SeasonCommand       | view/status/configure/end/activate/start → SeasonService, SeasonActivation                                    | D; mutation O; F, A         |
| /season-recap  | SeasonRecapCommand  | SeasonRecap, SeasonService; publish confirmation                                                              | O; F                        |
| /wrapped       | WrappedCommand      | PersonalSeasonWrapped, SeasonService; paging                                                                  | D; PI                       |
| /scripts       | ScriptsCommand      | titles-update → TitleService; confirmation                                                                    | O; C                        |

## Navi and miscellaneous — [Navi](navi.md), [Discord infrastructure](discord-infrastructure.md)

| Command    | Handler          | Delegation / subcommands                                                                            | Context; scope                            |
| ---------- | ---------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| /ask       | AskCommand       | AiRequestService, AiChannelPolicy                                                                   | D; N                                      |
| /vc        | VcCommand        | manage/create/delete/lock/unlock/add/remove/limit/info → VcInteractionPanel/TempVoiceChannelManager | G; botCommands, owner/organiser checks; C |
| /spectate  | SpectateCommand  | request/allow/status/rejoin/stop; original guild and voice channel bound DM approval                | G; F                                      |
| /help      | HelpCommand      | HelpTopics task menu; registered builder paths/options; role/context-filtered references            | D; C                                      |
| /timestamp | TimeStampCommand | TimestampUtil, timezone choices                                                                     | D; A, C                                   |
| /maps      | MapsCommand      | AnniMap enum                                                                                        | D; F                                      |
| /coinflip  | CoinflipCommand  | local random choice                                                                                 | D; F                                      |
| /website   | WebsiteCommand   | link response                                                                                       | D; F                                      |
| /wiki      | WikiCommand      | type/name options, AnniClass/AnniMap autocomplete; link response                                    | D; F (no registered wiki-specific test)   |
| /shotbow   | ShotbowCommand   | ShotbowStatusAPI, MinecraftServicesAPI                                                              | D; F                                      |
| /test      | TestCommand      | local test response; inspect before use                                                             | G; F                                      |

## Interaction lookup

- Autocomplete: `handleAutocomplete` in AnnouncementCommand, EventCommand, EventGameCommand, FixGameCommand, GameRequestCommand and WikiCommand. Event choices delegate via EventCommandSupport/EventTeamCommands/EventGameCommands. Authorise before returning protected choices; respond with choices (or empty array), never reply/defer.
- Buttons: search `buttonIds` and `handleButtonPress` in the command file. Selects: `selectMenuIds` / `handleSelectMenu` (announcement, game guide, event/sign, profile/title, punish). Modals: `modalIds` / `handleModalSubmit` (register, sign, profile editor, tierlist). InteractionRoutes resolves exact or delimited registered routes; overlapping new namespaces fail closed. Scenario router precedes command dispatch. PlayerContextCommands registers native user Apps actions View player profile and Review player; these are not slash paths. No separately registered message context menu in the current list; RoleCommand.ts is not loaded.
- Non-slash: `src/TeamsBot.ts` messageCreate → captain-plan DM, event picking, Navi mentions, tierlist, normal/scenario picking; reactions are read by feature handlers (e.g. EventGameDiscord.reactionUsers); voice operations go through DiscordUtil/TempVoiceChannelManager/EventVoiceTransfers. See infrastructure guide.

## Test starting points

Test basenames below are registered in tests/run.ts (cases/ or critical/, suffix .test.ts). For command-wide changes use C, including commandSize, basicCommands, helpCommand, interactionGuard, commandAuditLog, followupReliability and singleUseOperations. Builder changes always need commandSize. For feature regressions use the linked guide plus:

- A: announcementPreflight, gameRequestCommand, timestampChoices; EG: eventGameRules; ER: signVisibility, eventOperations; ET: eventTeamDiscordProvisioning; ED: eventDraftService.
- L: mvpCritical, classbanCritical, captainNominate, teamGenerationFlows, teamPlanCapture, scenarioGuide; R: fixGame, discordGameRecovery, activeGameRecovery.
- P: registerCritical, identityMutationSafety, minecraftNameHistory, ignsCommand, nicknameCommand. C: needCommand; M: modCheckCommand, punishExpungeCommand, punishmentExpiry; F: spectateCommand.
- PI: statsCommand, historyCommand, leaderboardMemory, profileCommand, titleCommands, wrappedCommand; C: tierList; F: seasonLifecycle, seasonRecap, websiteCommand, shotbowCommand. N: askDms, askVisibility, aiMention. C: vcCommand, scriptsCommand. Check actual selectors before relying on a narrower run.

See [Discord infrastructure](discord-infrastructure.md) for adding builders, acknowledgement, security, and helper recipes. Never validate by registering live commands.
