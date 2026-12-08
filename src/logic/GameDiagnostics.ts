import { GameInstance } from "../database/GameInstance";
import { CurrentGameManager } from "./CurrentGameManager";
import { GameRecoveryCoordinator } from "./ActiveGameRecovery";
import { MatchRecoveryGate } from "./MatchRecoveryGate";
import TeamCommand from "../commands/TeamCommand";
import { gameLifecycle } from "../ai/GameReadSnapshot";

/** In-memory, read-only organiser snapshot. No DB, Discord fetch, or scheduler calls. */
export function formatGameDiagnostics(game: GameInstance): string {
  const lifecycle = gameLifecycle(game);
  const active = lifecycle !== "inactive";
  // Preserve the existing slash-command wording while sharing stage semantics.
  const status =
    lifecycle === "awaiting cleanup or shutdown"
      ? "awaiting cleanup / shutdown"
      : lifecycle;

  const red = game.getPlayersOfTeam("RED").length;
  const blue = game.getPlayersOfTeam("BLUE").length;
  const undecided = game.getPlayersOfTeam("UNDECIDED").length;
  const session = TeamCommand.instance?.teamPickingSession;
  const captainRed = game.getCaptainOfTeam("RED");
  const captainBlue = game.getCaptainOfTeam("BLUE");
  const mapPoll = game.mapVoteManager;
  const minerushPoll = game.minerushVoteManager;
  const minerushSetting = game.settings.modifiers.find(
    (m) => m.category === "Minerushing"
  );
  const block =
    MatchRecoveryGate.getBlockReason() ??
    GameRecoveryCoordinator.getBlockReason();
  const timer = (handle: unknown) =>
    handle ? "handle present (pending unknown)" : "no handle";
  const time =
    game.startTime && Number.isFinite(game.startTime.getTime())
      ? `<t:${Math.floor(game.startTime.getTime() / 1000)}:F>`
      : "Unknown / not set";

  return [
    "**Game diagnostics (in-memory)**",
    `**Lifecycle:** ${status} | active: ${active ? "yes" : "no"}`,
    `**Correlation ID:** ${active ? (game.gameId ?? game.getLifecycleToken()) : "N/A (no active game)"}`,
    `**Scheduled start:** ${time}`,
    `**Rating:** organiser No Elo: ${game.organiserNoElo ? "yes" : "no"} | effective No Elo: ${game.noElo || game.isRelaxedSeason ? "yes" : "no"} | double: ${game.isDoubleElo ? "yes" : "no"}`,
    `**Scenario:** ${game.scenarios.definition?.name ?? "None"} | phase: ${game.scenarios.phase ?? "N/A"} | start block: ${game.scenarios.startBlock() ?? "none"}`,
    `**Players:** ${game.getRegisteredPlayerCount()} registered (RED ${red}, BLUE ${blue}, UNDECIDED ${undecided})`,
    `**Team picking:** ${game.teamsDecidedBy ?? session?.state ?? "not finalised"} | playable teams: ${game.hasFinalizedPlayableTeams() ? "yes" : "no"}`,
    `**Captains:** RED ${captainRed ? "assigned" : "missing"}, BLUE ${captainBlue ? "assigned" : "missing"}`,
    `**Map:** ${game.settings.map ?? "Unknown / not selected"} | poll: ${mapPoll ? (mapPoll.pollMessage ? "message present (open/closed unknown)" : "manager present; message unavailable") : "not tracked"}`,
    `**Minerush:** ${minerushSetting?.name ?? "Unknown / not selected"} | poll: ${minerushPoll ? (minerushPoll.pollMessage ? "message present (open/closed unknown)" : "manager present; message unavailable") : "not tracked"}`,
    `**Class bans:** ${game.areClassBansAnnounced() ? "announced" : "not announced"} | RED ${captainRed ? game.getCaptainBanCount(captainRed.discordSnowflake) : "N/A"}, BLUE ${captainBlue ? game.getCaptainBanCount(captainBlue.discordSnowflake) : "N/A"} (per captain limit ${game.getPerCaptainBanLimit()})`,
    `**Timers:** class warning ${timer(CurrentGameManager.classBanWarningTimeout)}, class final warning ${timer(CurrentGameManager.classBanFinalWarningTimeout)}, class deadline ${timer(CurrentGameManager.classBanDeadlineTimeout)}, captain reminder ${timer(CurrentGameManager.captainReminderTimeout)}, captain selection ${timer(CurrentGameManager.captainEnforceTimeout)}`,
    `**Recovery block:** ${block ? "yes (see server logs)" : "none reported"} | paused workflows: ${game.recoveryPausedWorkflows.length ? game.recoveryPausedWorkflows.length : "none"}`,
    `**Persistence / external cleanup:** ${game.isRestarting ? "shutdown in progress or unresolved" : "Unknown (not queried; database state is not inspected)"}`,
  ].join("\n");
}
