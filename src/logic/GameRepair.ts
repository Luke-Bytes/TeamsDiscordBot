import { createHash } from "node:crypto";
import { AnniClass } from "@prisma/client";
import type TeamCommand from "../commands/TeamCommand";
import { GameInstance } from "../database/GameInstance";
import { DraftTeamPickingSession } from "./teams/DraftTeamPickingSession";
import { RandomTeamPickingSession } from "./teams/RandomTeamPickingSession";
import { MatchRecoveryGate } from "./MatchRecoveryGate";
import { GameRecoveryCoordinator } from "./ActiveGameRecovery";
import { escapeIgn } from "../util/Utils";

export const selectionMethods = [
  "DRAFT",
  "SNAKE_DRAFT",
  "RANDOMISED",
  "ELO",
  "BALANCE",
] as const;
type SelectionMethod = (typeof selectionMethods)[number];

export type GameRepair =
  | {
      kind:
        | "clear-session"
        | "unfinalise"
        | "resume"
        | "restore-prestart"
        | "reset-mvp"
        | "reset-captain-bans"
        | "no-elo";
    }
  | { kind: "finalise" | "start"; method?: SelectionMethod }
  | { kind: "set-turn"; team: "RED" | "BLUE" }
  | { kind: "manual-pick"; target: string }
  | { kind: "add-vote"; voter: string; target: string }
  | { kind: "organiser-ban"; action: "add" | "remove"; value: AnniClass };

const teams = ["RED", "BLUE", "UNDECIDED"] as const;
type Session = TeamCommand["teamPickingSession"];

/** Only derived and bounded in-memory state; never includes messages/client objects. */
export function repairFingerprint(
  game: GameInstance,
  session: Session
): string {
  const roster = teams.map((team) =>
    game.teams[team].map((p) => [
      p.discordSnowflake,
      p.playerId,
      p.ignUsed,
      p.captain,
      p.draftSlotPlacement,
    ])
  );
  const proposal =
    session instanceof DraftTeamPickingSession
      ? session.inspectRepairProgress()
      : session instanceof RandomTeamPickingSession
        ? teams.map((team) =>
            session.proposedTeams[team].map((p) => p.discordSnowflake)
          )
        : null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        game.getLifecycleToken(),
        game.gameId,
        game.announced,
        game.isFinished,
        game.getGameStartStatus(),
        game.endWorkflowStatus,
        game.isRestarting,
        game.startTime,
        game.endTime,
        game.gameWinner,
        game.teamsDecidedBy,
        roster,
        [...game.lateSignups],
        [...game.captainNominations],
        session?.state,
        proposal,
        game.recoveryDraftProgress,
        game.scenarios.selectedId,
        game.scenarios.phase,
        game.mvpVotes,
        game.getMvpVoterIds(),
        game.MVPPlayerRed,
        game.MVPPlayerBlue,
        game.settings,
        game.classBanMode,
        game.classBanLimit,
        game.exportRecoveryMetadata(),
        game.noElo,
        game.organiserNoElo,
        game.isDoubleElo,
        game.isRelaxedSeason,
      ])
    )
    .digest("hex");
}

function assertRepairable(game: GameInstance, prestart: boolean): void {
  if (
    MatchRecoveryGate.getBlockReason() ||
    GameRecoveryCoordinator.getBlockReason()
  )
    throw new Error(
      "Persistence or recovery is unresolved. Do not override it."
    );
  if (
    !game.announced ||
    !game.gameId ||
    game.gameId !== game.getLifecycleToken() ||
    game.isRestarting ||
    game.endWorkflowStatus !== "idle" ||
    game.getGameStartStatus() === "starting"
  )
    throw new Error(
      "No repairable announced game, or lifecycle workflow is active/unresolved."
    );
  if (game.scenarios.selectedId || game.scenarios.hasRuntime)
    throw new Error(
      "Scenario-specific mutation is not supported. Use scenario recovery."
    );
  if (
    prestart &&
    (game.getGameStartStatus() !== "idle" ||
      game.isFinished ||
      game.endTime ||
      game.gameWinner)
  )
    throw new Error("This repair is only supported before game start.");
}

function assertRoster(game: GameInstance): void {
  const roster = game.getPlayers();
  if (
    new Set(roster.map((p) => p.discordSnowflake)).size !== roster.length ||
    new Set(roster.map((p) => p.playerId)).size !== roster.length
  )
    throw new Error(
      "Duplicate roster membership; reconcile registrations first."
    );
  if (
    game.teams.UNDECIDED.some((p) => p.captain) ||
    ["RED", "BLUE"].some(
      (team) =>
        game.teams[team as "RED" | "BLUE"].filter((p) => p.captain).length > 1
    )
  )
    throw new Error("Invalid captain assignments; reconcile captains first.");
}

function canDiscardSession(game: GameInstance, session: Session): void {
  if (!session) throw new Error("No session to clear.");
  if (
    !(
      session instanceof DraftTeamPickingSession ||
      session instanceof RandomTeamPickingSession
    )
  )
    throw new Error("Unsupported session type.");
  if (session instanceof DraftTeamPickingSession) {
    for (const team of ["RED", "BLUE"] as const) {
      const committed = new Set(
        game.teams[team].map((p) => p.discordSnowflake)
      );
      if (
        session.proposedTeams[team].some(
          (p) => !committed.has(p.discordSnowflake)
        )
      )
        throw new Error(
          "Uncommitted draft picks exist. Resume or finalise rather than discard them."
        );
    }
  }
}

export function describeRepair(
  game: GameInstance,
  command: TeamCommand,
  repair: GameRepair
): string {
  const session = command.teamPickingSession;
  const prestart = [
    "clear-session",
    "unfinalise",
    "resume",
    "set-turn",
    "manual-pick",
    "reset-captain-bans",
    "organiser-ban",
  ].includes(repair.kind);
  assertRepairable(game, prestart);
  assertRoster(game);
  switch (repair.kind) {
    case "clear-session":
      canDiscardSession(game, session);
      return `Session ${session?.state} → none; committed roster and registrations unchanged.`;
    case "unfinalise":
      if (!game.teamsDecidedBy) throw new Error("Teams are not finalised.");
      if (session) canDiscardSession(game, session);
      return `Selection method ${game.teamsDecidedBy} → none; all current assignments retained.`;
    case "resume":
    case "set-turn":
    case "manual-pick": {
      if (
        !(session instanceof DraftTeamPickingSession) ||
        session.state !== "inProgress" ||
        session.finishedPicking ||
        game.teamsDecidedBy
      )
        throw new Error("No eligible unfinished ordinary draft.");
      if (repair.kind === "manual-pick") {
        const pick = session.validateManualPick(game, repair.target);
        return `Pick ${escapeIgn(pick.player.ignUsed || repair.target)} for ${pick.team} from ${pick.pool} using normal draft rules.`;
      }
      const expected = session.validateRepairTurn(
        game,
        repair.kind === "set-turn" ? repair.team : undefined
      );
      return `Draft turn ${session.turn ?? "unknown"} → ${expected}; re-arm timer without changing picks.`;
    }
    case "finalise":
      if (game.teamsDecidedBy)
        throw new Error(
          "Teams already finalised; inspect or unfinalise first."
        );
      if (
        game.isFinished ||
        game.endTime ||
        game.gameWinner ||
        game.getMvpVoterIds().length ||
        Object.keys(game.mvpVotes.RED).length ||
        Object.keys(game.mvpVotes.BLUE).length ||
        game.MVPPlayerRed ||
        game.MVPPlayerBlue
      )
        throw new Error("End/result evidence exists; cannot finalise teams.");
      if (game.getGameStartStatus() === "started") {
        if (session?.state === "inProgress" || game.recoveryDraftProgress)
          throw new Error(
            "Unresolved team picking; cannot restore the live marker safely."
          );
        if (!repair.method || !selectionMethods.includes(repair.method))
          throw new Error(
            "Explicit actual selection method required for a started game."
          );
        if (!game.teams.RED.length || !game.teams.BLUE.length)
          throw new Error("Both RED and BLUE must contain players.");
        return `Restore selection method none → ${repair.method} on the started game; preserve RED ${game.teams.RED.length}, BLUE ${game.teams.BLUE.length}, undecided ${game.teams.UNDECIDED.length}. Confirm only if these are the actual match teams and method.`;
      }
      if (session instanceof DraftTeamPickingSession) {
        if (repair.method)
          throw new Error("Draft method is inferred; omit method.");
        const proposed = session.completedDraftTeams(game, true);
        return `Commit draft RED ${proposed.RED.length}, BLUE ${proposed.BLUE.length}, undecided ${proposed.UNDECIDED.length}.`;
      }
      if (session)
        throw new Error(
          "Clear the stale session or use its normal confirmation."
        );
      if (!repair.method || !selectionMethods.includes(repair.method))
        throw new Error(
          "Explicit actual selection method required for manually assembled teams."
        );
      if (
        !game.teams.RED.length ||
        !game.teams.BLUE.length ||
        game.teams.UNDECIDED.some((p) => !game.isLateSignup(p.discordSnowflake))
      )
        throw new Error(
          "Manually assembled teams must contain all registered players except late signups."
        );
      return `Selection method none → ${repair.method}; RED ${game.teams.RED.length}, BLUE ${game.teams.BLUE.length}, undecided ${game.teams.UNDECIDED.length}.`;
    case "start": {
      if (game.getGameStartStatus() !== "idle")
        throw new Error("Game is already started.");
      if (
        game.isFinished ||
        game.endTime ||
        game.gameWinner ||
        game.getMvpVoterIds().length ||
        Object.keys(game.mvpVotes.RED).length ||
        Object.keys(game.mvpVotes.BLUE).length ||
        game.MVPPlayerRed ||
        game.MVPPlayerBlue
      )
        throw new Error("End/result evidence exists; cannot mark started.");
      if (session?.state === "inProgress" || game.recoveryDraftProgress)
        throw new Error("Unresolved team picking; cannot mark started safely.");
      if (!game.teams.RED.length || !game.teams.BLUE.length)
        throw new Error("Both RED and BLUE must contain players.");
      if (game.teamsDecidedBy && repair.method)
        throw new Error("Selection method already recorded; omit method.");
      if (
        !game.teamsDecidedBy &&
        (!repair.method || !selectionMethods.includes(repair.method))
      )
        throw new Error(
          "Explicit actual selection method required when teams are not finalised."
        );
      if (game.organiserNoElo && game.isDoubleElo)
        throw new Error(
          "No Elo conflicts with Double Elo; correct settings first."
        );
      const noElo =
        game.noElo ||
        game.organiserNoElo ||
        game.isRelaxedSeason ||
        game.shouldBeNoEloForPlayerCount();
      return `Start status idle → started; selection method ${game.teamsDecidedBy ?? "none"} → ${game.teamsDecidedBy ?? repair.method}; No Elo ${game.noElo} → ${noElo}. Preserve RED ${game.teams.RED.length}, BLUE ${game.teams.BLUE.length}, undecided ${game.teams.UNDECIDED.length}. No voice moves, roles, messages or normal start workflow. Confirm only if the match has actually started and the roster is correct.`;
    }
    case "restore-prestart":
      if (game.getGameStartStatus() === "idle" && !game.isFinished)
        throw new Error("Game is already pre-start.");
      if (
        game.endTime ||
        game.gameWinner ||
        game.getMvpVoterIds().length ||
        Object.keys(game.mvpVotes.RED).length ||
        Object.keys(game.mvpVotes.BLUE).length ||
        game.MVPPlayerRed ||
        game.MVPPlayerBlue
      )
        throw new Error("End/result evidence exists; cannot reopen.");
      return `Start status ${game.getGameStartStatus()}, finished ${game.isFinished} → idle / not finished. Only use if the match has not actually started.`;
    case "reset-mvp":
      if (!game.isFinished || !game.hasFinalizedPlayableTeams())
        throw new Error("MVP voting is not open.");
      return `Clear both teams' vote totals and ${game.getMvpVoterIds().length} recorded voters${game.noElo || game.organiserNoElo || game.isRelaxedSeason ? "" : " (including voting Elo eligibility)"}.`;
    case "add-vote": {
      if (!game.isFinished || !game.hasFinalizedPlayableTeams())
        throw new Error("MVP voting is not open.");
      const team = (["RED", "BLUE"] as const).find((t) =>
        game.teams[t].some((p) => p.discordSnowflake === repair.voter)
      );
      if (
        !team ||
        repair.voter === repair.target ||
        game.hasVotedMvp(repair.voter) ||
        !game.teams[team].some(
          (p) => p.discordSnowflake === repair.target && !p.captain
        )
      )
        throw new Error("Invalid or already recorded MVP vote.");
      const label = (id: string) =>
        escapeIgn(
          game.teams[team].find((p) => p.discordSnowflake === id)?.ignUsed || id
        );
      return `Record verified ${team} vote ${label(repair.voter)} → ${label(repair.target)}; count ${game.mvpVotes[team][repair.target] ?? 0} → ${(game.mvpVotes[team][repair.target] ?? 0) + 1}.`;
    }
    case "reset-captain-bans":
      if (!game.startTime || game.startTime.getTime() <= Date.now())
        throw new Error(
          "Ban deadline may have passed; cannot safely reopen captain voting."
        );
      if (game.areClassBansAnnounced())
        throw new Error("Bans already announced; cannot reset safely.");
      return `Clear ${game.getTotalCaptainBans()} captain ban counter(s), captain locks and captain ban lists; preserve organiser bans.`;
    case "organiser-ban": {
      if (
        game.areClassBansAnnounced() ||
        !Object.values(AnniClass).includes(repair.value)
      )
        throw new Error("Bans already announced or invalid class.");
      const protectedCategory =
        repair.value === AnniClass.SWAPPER
          ? "Swapper"
          : repair.value === AnniClass.TRANSPORTER
            ? "TP Enabled - Skying Banned"
            : undefined;
      if (
        repair.action === "add" &&
        protectedCategory &&
        game.settings.modifiers.some((m) => m.category === protectedCategory)
      )
        throw new Error("Class is protected by an active modifier.");
      const present = game.settings.organiserBannedClasses.includes(
        repair.value
      );
      if (
        repair.action === "add" &&
        (present ||
          game.settings.sharedCaptainBannedClasses.includes(repair.value) ||
          Object.values(game.settings.nonSharedCaptainBannedClasses).some(
            (list) => list.includes(repair.value)
          ))
      )
        throw new Error("Class is already banned; preserve captain ownership.");
      if (repair.action === "remove" && !present)
        throw new Error("Class is not an organiser ban.");
      return `Organiser ban ${repair.value}: ${present ? "present" : "absent"} → ${repair.action === "add" ? "present" : "absent"}.`;
    }
    case "no-elo":
      if (game.organiserNoElo && !game.isDoubleElo)
        throw new Error("Already explicitly No Elo.");
      return `Organiser No Elo ${game.organiserNoElo} → true; Double Elo ${game.isDoubleElo} → false.`;
  }
}

/** Caller must own the idle repair boundary. No await or external side effects. */
export function applyRepair(
  game: GameInstance,
  command: TeamCommand,
  repair: GameRepair
): string {
  const change = describeRepair(game, command, repair);
  const session = command.teamPickingSession;
  const clear = () => {
    if (session instanceof DraftTeamPickingSession)
      session.invalidateForRepair();
    else if (session) session.state = "cancelled";
    command.teamPickingSession = undefined;
  };
  switch (repair.kind) {
    case "clear-session":
      clear();
      break;
    case "unfinalise":
      clear();
      game.changeHowTeamsDecided(null);
      break;
    case "resume":
      (session as DraftTeamPickingSession).resumeTurn(game);
      break;
    case "set-turn":
      (session as DraftTeamPickingSession).resumeTurn(game, repair.team);
      break;
    case "manual-pick":
      throw new Error(
        "Manual picks require the normal roster-operation queue."
      );
    case "finalise":
      if (
        game.getGameStartStatus() === "idle" &&
        session instanceof DraftTeamPickingSession
      )
        session.commitCompletedDraft(game, true);
      else game.changeHowTeamsDecided(repair.method!);
      break;
    case "start":
      if (game.tryBeginGameStart() !== "acquired")
        throw new Error("Game start is no longer available.");
      if (!game.teamsDecidedBy) game.changeHowTeamsDecided(repair.method!);
      // Never turn an existing unrated match into a rated match during repair.
      game.noElo =
        game.noElo ||
        game.organiserNoElo ||
        game.isRelaxedSeason ||
        game.shouldBeNoEloForPlayerCount();
      game.completeGameStart();
      break;
    case "restore-prestart":
      game.restorePreStartPhase();
      break;
    case "reset-mvp":
      game.resetMvpVoting();
      break;
    case "add-vote": {
      const result = game.voteMvp(repair.voter, repair.target);
      if (result.error) throw new Error(result.error);
      break;
    }
    case "reset-captain-bans":
      game.resetCaptainBans();
      break;
    case "organiser-ban":
      if (repair.action === "add")
        game.settings.organiserBannedClasses.push(repair.value);
      else
        game.settings.organiserBannedClasses =
          game.settings.organiserBannedClasses.filter(
            (c) => c !== repair.value
          );
      break;
    case "no-elo":
      game.organiserNoElo = true;
      game.isDoubleElo = false;
      game.refreshNoElo();
      break;
  }
  return change;
}

export function repairFindings(game: GameInstance, session: Session): string[] {
  const findings: string[] = [];
  try {
    assertRoster(game);
  } catch (error) {
    findings.push(String(error));
  }
  if (
    session instanceof DraftTeamPickingSession &&
    session.finishedPicking &&
    session.state === "inProgress"
  )
    findings.push(
      "Completed draft awaiting confirmation; use /fix-game finalise if the normal button is unavailable."
    );
  if (session?.state === "finalized" && !game.teamsDecidedBy)
    findings.push(
      "Finalised session has no recorded selection method. Inspect assignments before repairing."
    );
  if (game.getGameStartStatus() === "started" && !game.teamsDecidedBy)
    findings.push(
      "Started game has no selection method; verify the teams and actual method before finalising."
    );
  if (game.teamsDecidedBy && !game.hasFinalizedPlayableTeams())
    findings.push("Selection method recorded without two playable teams.");
  if (
    session?.state === "inProgress" &&
    game.getGameStartStatus() === "started"
  )
    findings.push(
      "Active session during started game; investigate actual phase."
    );
  if (
    game.endWorkflowStatus !== "idle" ||
    game.isRestarting ||
    game.getGameStartStatus() === "starting" ||
    MatchRecoveryGate.getBlockReason() ||
    GameRecoveryCoordinator.getBlockReason()
  )
    findings.push("Lifecycle or recovery unresolved: mutations blocked.");
  if (game.scenarios.selectedId || game.scenarios.hasRuntime)
    findings.push(
      "Scenario active: use scenario recovery rather than these repairs."
    );
  for (const team of ["RED", "BLUE"] as const) {
    if (
      Object.entries(game.mvpVotes[team]).some(
        ([id, count]) =>
          !Number.isSafeInteger(count) ||
          count <= 0 ||
          !game.teams[team].some((p) => p.discordSnowflake === id && !p.captain)
      )
    )
      findings.push(
        `Invalid or stale ${team} MVP totals; inspect before shutdown.`
      );
  }
  return findings;
}
