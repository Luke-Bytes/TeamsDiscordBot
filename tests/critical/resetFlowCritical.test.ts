import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { GameInstance } from "../../src/database/GameInstance";
import TeamCommand from "../../src/commands/TeamCommand";
import { gameFeed } from "../../src/logic/gameFeed/GameFeed";
import { prismaClient } from "../../src/database/prismaClient";
import { Channels } from "../../src/Channels";
import { DraftTeamPickingSession } from "../../src/logic/teams/DraftTeamPickingSession";

test("resetCurrentGame clears timers, sessions, votes, and state in-place", async () => {
  (prismaClient as any).game = (prismaClient as any).game || {};
  (prismaClient as any).game.saveGameFromInstance = async () => {};

  const teamCmd = new TeamCommand();
  (teamCmd as any).teamPickingSession = {
    state: "inProgress",
    getState() {
      return "inProgress" as const;
    },
  } as any;

  // Prepare a current game with set state and stub vote managers
  const pre = GameInstance.getInstance();
  pre.announced = true;
  pre.isFinished = false;
  pre.gameWinner = "RED";
  pre.organiser = "Old Organiser";
  pre.host = "Old Host";
  pre.blueMeanElo = 1234;
  pre.redMeanElo = 987;
  pre.blueExpectedScore = 0.75;
  pre.redExpectedScore = 0.25;
  pre.lateSignups.add("late-player");
  let mapCanceled = false;
  let minerushCanceled = false;
  (pre as any).mapVoteManager = {
    cancelVote: () => {
      mapCanceled = true;
    },
  } as any;
  (pre as any).minerushVoteManager = {
    cancelVote: () => {
      minerushCanceled = true;
    },
  } as any;

  // Stub gameFeed removal to observe it being called
  let feedCleared = false;
  const originalRemoveAll = (gameFeed as any).removeAllFeedMessages;
  (gameFeed as any).removeAllFeedMessages = () => {
    feedCleared = true;
  };

  // Create some timers that should be cleared
  (CurrentGameManager as any).classBanWarningTimeout = setTimeout(
    () => {},
    1000000
  );
  CurrentGameManager.classBanFinalWarningTimeout = setTimeout(
    () => {},
    1000000
  );
  (CurrentGameManager as any).classBanDeadlineTimeout = setTimeout(
    () => {},
    1000000
  );

  // Act: reset the game via manager
  await CurrentGameManager.resetCurrentGame();

  // Assertions: same instance object, but state reset
  const post = GameInstance.getInstance();
  if (post !== pre)
    throw new Error("GameInstance reference changed (should reset in-place)");
  if (post.announced) throw new Error("announced not reset to false");
  if (post.getPlayers().length !== 0) throw new Error("players not cleared");
  if (post.gameWinner) throw new Error("gameWinner not cleared");
  if (post.organiser || post.host)
    throw new Error("organiser/host not cleared");
  if (
    post.blueMeanElo !== undefined ||
    post.redMeanElo !== undefined ||
    post.blueExpectedScore !== undefined ||
    post.redExpectedScore !== undefined
  )
    throw new Error("Elo result fields not cleared");
  if (post.lateSignups.size !== 0) throw new Error("lateSignups not cleared");
  if (!mapCanceled) throw new Error("mapVoteManager.cancelVote was not called");
  if (!minerushCanceled)
    throw new Error("minerushVoteManager.cancelVote was not called");
  if (!feedCleared)
    throw new Error("gameFeed.removeAllFeedMessages was not called");
  if ((CurrentGameManager as any).classBanWarningTimeout)
    throw new Error("classBanWarningTimeout not cleared");
  if (CurrentGameManager.classBanFinalWarningTimeout)
    throw new Error("classBanFinalWarningTimeout not cleared");
  if ((CurrentGameManager as any).classBanDeadlineTimeout)
    throw new Error("classBanDeadlineTimeout not cleared");
  if ((TeamCommand.instance as any).teamPickingSession)
    throw new Error("teamPickingSession not cleared");

  // Restore stubbed method
  (gameFeed as any).removeAllFeedMessages = originalRemoveAll;
});

test("end-of-game reset does not announce cancellation of a finalized draft", async () => {
  const originalChannel = Channels.teamPicking;
  const sent: string[] = [];
  const command = new TeamCommand();
  const draft = new DraftTeamPickingSession();
  let deleted = false;
  draft.state = "finalized";
  draft.embedMessage = {
    delete: async () => {
      deleted = true;
    },
  } as any;
  command.teamPickingSession = draft;
  Channels.teamPicking = {
    isSendable: () => true,
    send: async (message: string) => {
      sent.push(message);
    },
  } as any;

  try {
    await CurrentGameManager.resetCurrentGame();
    assertEqual(sent.length, 0, "Finished draft cleanup should be silent");
    assert(deleted, "Finished draft message is cleaned up");
    assertEqual(command.teamPickingSession, undefined, "Session is detached");
  } finally {
    Channels.teamPicking = originalChannel;
    command.teamPickingSession = undefined;
  }
});

test("active draft cancellation announces once, even after repeated cleanup", async () => {
  const originalChannel = Channels.teamPicking;
  const sent: string[] = [];
  const command = new TeamCommand();
  Channels.teamPicking = {
    isSendable: () => true,
    send: async (message: string) => {
      sent.push(message);
    },
  } as any;

  try {
    const activeDraft = new DraftTeamPickingSession();
    command.teamPickingSession = activeDraft;
    await command.resetTeamPickingSession();
    assertEqual(sent.length, 1, "Active draft cancellation is announced once");
    assertEqual(
      sent[0],
      "Draft picking cancelled.",
      "Cancellation notice is correct"
    );
    await activeDraft.cancelSession();
    assertEqual(sent.length, 1, "Repeated cancellation should be silent");

    const alreadyCancelled = new DraftTeamPickingSession();
    alreadyCancelled.state = "cancelled";
    command.teamPickingSession = alreadyCancelled;
    await command.resetTeamPickingSession();
    assertEqual(sent.length, 1, "Button-cancel cleanup should not post again");
  } finally {
    Channels.teamPicking = originalChannel;
    command.teamPickingSession = undefined;
  }
});

test("resetGameInstance saves and resets in-place without stale references", async () => {
  // Stub prisma save to track it was called
  let saved = 0;
  (prismaClient as any).game = (prismaClient as any).game || {};
  (prismaClient as any).game.saveGameFromInstance = async () => {
    saved++;
  };

  const inst = GameInstance.getInstance();
  inst.announced = true;
  inst.isFinished = true;
  inst.settings.organiserBannedClasses = ["ACROBAT" as any];

  const beforeRef = inst;
  await GameInstance.resetGameInstance();
  const afterRef = GameInstance.getInstance();

  if (saved !== 1)
    throw new Error("Expected game.saveGameFromInstance to be called once");
  if (afterRef !== beforeRef)
    throw new Error("GameInstance reference replaced (should reset in-place)");
  if (afterRef.announced)
    throw new Error("announced not cleared on in-place reset");
  if (afterRef.settings.organiserBannedClasses.length !== 0)
    throw new Error("organiserBannedClasses not cleared on in-place reset");
});
