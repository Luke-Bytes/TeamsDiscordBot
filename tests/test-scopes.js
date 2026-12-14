// The full suite's ordered imports in run.ts are authoritative. Scope selectors
// match module basenames, not registered test names.
const scopes = Object.freeze({
  "event-game": [/^eventGame/, /^commandSize$/],
  "event-registration": [
    /^event(?:IdentitySync|ManualPromotion|Operations|PolicyValidation|Presentation|QuestionReopen|Reconciliation|Regression|SignupReminder|Deletion)$/,
    /^signVisibility$/,
  ],
  "event-teams": [
    /^eventTeam/,
    /^event(?:Operations|Presentation|Reconciliation|Deletion|Regression)$/,
  ],
  "event-drafting": [
    /^eventDraft/,
    /^event(?:PickingOwnership|TeamTransaction|TeamDiscordProvisioning)$/,
  ],
  "player-information": [
    /^(?:profileCommand|titleCommands|titleIntegration|titleHistory|statsCommand|historyCommand|historyLifecycle|leaderboardMemory|leaderboard-interaction-review-temporary-20261127|personalSeasonWrapped|wrappedCommand)$/,
  ],
  moderation: [
    /^(?:modCheckCommand|punishExpungeCommand|punishmentExpiry|cross-system-release-review-20261127-local)$/,
  ],
  navi: [
    /^(?:ai[A-Z]|navi[A-Z])/,
    /^ask(?:Dms|Visibility)$/,
    /^shotbowKnowledge$/,
  ],
  "player-registration": [
    /^(?:registerCritical|registrationOptimisations|registrationMilestones|identityMutationSafety|minecraftLookupStatus|minecraftNameHistory|eventIdentitySync|eventGameIdentity|ignsCommand|nicknameCommand|unregisterRoleCleanup|playerRemoveRoleCleanup|playerAndCaptain|signVisibility)$/,
  ],
  announcements: [
    /^announcement/,
    /^(?:seasonAnnouncements|gameRequestCommand|timestampChoices|mapVoteTiming|timeBased|eventGameRules|schedulerCancelCritical)$/,
  ],
  "game-lifecycle": [
    /^scenario/,
    /^(?:e2eHappyPath|gameNoElo|eloUtilBreakdown|winStreakAppliedOnCurrentWin|delayedBan|matchPersistenceAtomic|gameLifecycleTransitions|gameStartGuard|resetFlowCritical|schedulerCancelCritical|twoConsecutiveGames|lifecycleMutationRaces|lastGameTeamCorrection|winnerCommandConfirm|staleResultControls|fixGame|historyLifecycle|mvpCritical|classbanCritical|classBanModes|sharedBansDefault|autoCaptainCleanup|captainNominateCritical|captainNominate|captainPlanDM|needCommand|lateSignupDraft|randomTeams|eloBalanceTeams|teamPlanCapture|teamGenerationFlows|teamGenerationConcurrency|teamGenerationUserErrors|snakeDraftTeams|playerAndCaptain|playerRemoveRoleCleanup|unregisterRoleCleanup|mapVoteTiming|voiceTransferPerformance|vcCommand|impostors|productionEdgeCases|productionEdgeConcurrency|systemEdgeCases|singleUseOperations|lifecycle-feed-review-temporary-20261127|cross-system-release-review-20261127-local)$/,
  ],
  recovery: [
    /^(?:activeGameRecovery|activeGameRecoveryProcesses|discordGameRecovery|matchPersistenceAtomic|recoveryAndDiscordIntegrity|mongoIntegrationSafety|lifecycleMutationRaces|fixGame|eventReconciliation|eventPickingOwnership|eventTeamTransaction|eventTeamDiscordProvisioning|singleUseOperations|lifecycle-feed-review-temporary-20261127|cross-system-release-review-20261127-local)$/,
  ],
  commands: [
    /^(?:commandSize|commandAuditLog|basicCommands|helpCommand|interactionGuard|eventRegression|eventGameRules|gameRequestCommand|scriptsCommand|askVisibility|signVisibility|followupReliability|singleUseOperations|voiceTransferPerformance|targetedReliability|discordUtilMoveToVC|discordRateLimitLog|vcCommand|utils|winnerCommandConfirm|delayedBan|profileCommand|modCheckCommand|punishExpungeCommand|tierList|needCommand|historyCommand|statsCommand|leaderboardMemory|leaderboard-interaction-review-temporary-20261127)$/,
  ],
  runner: [/^testRunnerIntegrity$/],
});

function parseArgs(args, env = process.env) {
  let scope;
  let watch = false;
  let check = false;
  let verbose = false;
  let list = false;
  function setScope(value) {
    if (scope !== undefined) throw new Error("Specify only one test scope.");
    if (!value || value.startsWith("-")) throw new Error("Missing test scope.");
    scope = value;
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--scope") setScope(args[++i]);
    else if (arg.startsWith("--scope=")) setScope(arg.slice(8));
    else if (arg === "--watch") watch = true;
    else if (arg === "--watch-check") check = true;
    else if (arg === "--verbose") verbose = true;
    else if (arg === "--list-scopes") list = true;
    else if (!arg.startsWith("-")) setScope(arg);
    else throw new Error("Unknown test runner argument: " + arg);
  }
  scope ??= env.NAVI_TEST_ONLY === "1" ? "navi" : "all";
  if (scope !== "all" && !Object.hasOwn(scopes, scope)) {
    throw new Error("Unknown test scope: " + scope + ". Use --list-scopes.");
  }
  if (watch && check)
    throw new Error("Choose --watch or --watch-check, not both.");
  return { scope, watch, check, verbose, list };
}

function selectSource(source, scope) {
  if (scope !== "all" && !Object.hasOwn(scopes, scope)) {
    throw new Error("Unknown test scope: " + scope);
  }
  let modules = [];
  // Only the standalone side-effect imports in run.ts register test modules.
  // Keep both offline guards and the harness in their original positions.
  const contents = source
    .split(/\r?\n/)
    .filter((line) => {
      const match = /^\s*import ["'](\.\/[^"']+)["'];\s*$/.exec(line);
      if (!match || match[1].startsWith("./framework/")) return true;
      const name = match[1]
        .split("/")
        .pop()
        .replace(/\.test$/, "");
      if (
        scope !== "all" &&
        !scopes[scope].some((pattern) => pattern.test(name))
      )
        return false;
      modules.push(match[1]);
      return true;
    })
    .join("\n");
  if (!modules.length)
    throw new Error("No test modules selected for scope: " + scope);
  return { contents, modules };
}

module.exports = { scopes, parseArgs, selectSource };
