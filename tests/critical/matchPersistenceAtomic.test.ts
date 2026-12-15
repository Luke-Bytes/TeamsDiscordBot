import { Team } from "@prisma/client";
import { GameInstance } from "../../src/database/GameInstance";
import {
  MatchCommitUncertainError,
  persistCompletedMatch,
} from "../../src/database/MatchPersistence";
import { PlayerInstance } from "../../src/database/PlayerInstance";
import { Elo } from "../../src/logic/Elo";
import { ScenarioCoordinator } from "../../src/logic/scenarios/ScenarioCoordinator";
import { ScenarioRegistry } from "../../src/logic/scenarios/ScenarioRegistry";
import { test } from "../framework/test";
import { assert } from "../framework/assert";
import {
  createMatchPersistenceFixture,
  OfflineMatchStats,
} from "../framework/offlinePrisma";

const initialStats = (playerId: string): OfflineMatchStats => ({
  id: `stats-${playerId}`,
  playerId,
  seasonId: "season-1",
  elo: 1000,
  wins: 2,
  losses: 1,
  winStreak: 2,
  loseStreak: 0,
  biggestWinStreak: 2,
  biggestLosingStreak: 1,
});

function gameFixture() {
  const game = GameInstance.getInstance();
  game.reset();
  game.beginConfirmedAnnouncement();
  game.startTime = new Date("2026-10-29T18:00:00Z");
  game.endTime = new Date("2026-10-29T19:00:00Z");
  game.isFinished = true;
  game.gameWinner = Team.RED;
  game.teamsDecidedBy = "RANDOMISED";
  const red = {
    ...initialStats("red-1"),
    discordSnowflake: "discord-red",
    ignUsed: "Red",
    captain: true,
  } as unknown as PlayerInstance;
  const blue = {
    ...initialStats("blue-1"),
    discordSnowflake: "discord-blue",
    ignUsed: "Blue",
  } as unknown as PlayerInstance;
  game.teams.RED = [red];
  game.teams.BLUE = [blue];
  game.calculateMeanEloAndExpectedScore();
  return { game, red, blue };
}

function fakeStore(
  missingStatsFor?: string,
  seasonType: "RANKED" | "RELAXED" = "RANKED"
) {
  return createMatchPersistenceFixture({
    players: [
      { id: "red-1", discordSnowflake: "discord-red" },
      { id: "blue-1", discordSnowflake: "discord-blue" },
    ],
    stats: ["red-1", "blue-1"]
      .filter((id) => id !== missingStatsFor)
      .map(initialStats),
    seasonId: "season-1",
    seasonType,
  });
}

test("match persistence rolls back every injected critical write and preserves in-memory stats", async () => {
  for (let failAt = 1; failAt <= 7; failAt++) {
    const { game, red, blue } = gameFixture();
    const fake = fakeStore();
    fake.failAt(failAt);
    let failed = false;
    try {
      await persistCompletedMatch(game, fake.store);
    } catch (error) {
      failed = error instanceof MatchCommitUncertainError;
    }
    assert(failed, `write ${failAt} must fail closed`);
    const after = fake.state();
    assert(
      Object.keys(after.games).length === 0,
      "No game may commit partially"
    );
    assert(
      after.participations.length === 0 && after.histories.length === 0,
      "No participation/history may commit partially"
    );
    assert(
      after.stats["red-1"].wins === 2 && after.stats["blue-1"].losses === 1,
      "Stats must roll back"
    );
    assert(
      red.wins === 2 && blue.losses === 1 && red.elo === 1000,
      "In-memory state must be unchanged"
    );
  }
});

test("repeated and concurrent same-match saves commit participation, Elo and streaks once", async () => {
  const { game, red } = gameFixture();
  const fake = fakeStore();
  const expectedElo = new Elo().calculateNewElo(red, 3);
  assert(
    expectedElo > new Elo().calculateNewElo(red, 2),
    "Third win earns a bonus"
  );
  const [first, second] = await Promise.all([
    persistCompletedMatch(game, fake.store),
    persistCompletedMatch(game, fake.store),
  ]);
  const third = await persistCompletedMatch(game, fake.store);
  assert(
    first.id === second.id && second.id === third.id,
    "Same ID across concurrent/retry"
  );
  const state = fake.state();
  assert(Object.keys(state.games).length === 1, "Only one game");
  assert(
    state.participations.length === 2 && state.histories.length === 2,
    "Only one participation and Elo history per player"
  );
  assert(
    state.stats["red-1"].wins === 3 && state.stats["blue-1"].losses === 2,
    "Statistics must be incremented once"
  );
  assert(state.stats["red-1"].winStreak === 3, "Streak must increment once");
  assert(
    state.stats["red-1"].elo === expectedElo,
    "Stored rating includes bonus for this win, not the pre-match streak"
  );
  assert(
    red.winStreak === 2 && red.elo === 1000,
    "In-memory state is not advanced by commit"
  );
});

test("lost acknowledgement after match commit resolves by stored fingerprint, never reapplies", async () => {
  const { game } = gameFixture();
  const fake = fakeStore();
  fake.failAfterCommit();
  const result = await persistCompletedMatch(game, fake.store);
  assert(
    result.id === game.gameId,
    "Committed match detected after acknowledgement loss"
  );
  const again = await persistCompletedMatch(game, fake.store);
  assert(again.id === result.id, "Identical retry is recognised");
  assert(
    fake.state().participations.length === 2,
    "No duplicate writes on retry"
  );
});

test("unknown commit status stays unresolved when confirmation read fails", async () => {
  const { game } = gameFixture();
  const fake = fakeStore();
  fake.failAfterCommit();
  fake.failConfirmationRead();
  let uncertain = false;
  try {
    await persistCompletedMatch(game, fake.store);
  } catch (error) {
    uncertain =
      error instanceof MatchCommitUncertainError &&
      error.matchId === game.gameId;
  }
  assert(uncertain, "Unknown commit status requires operator inspection");
  assert(
    fake.state().participations.length === 2,
    "A lost acknowledgement must not be interpreted as rollback"
  );
});

test("stale stats and conflicting saved payloads are rejected without overwrites", async () => {
  const { game } = gameFixture();
  const fake = fakeStore();
  game.teams.RED[0].wins = 99;
  let staleRejected = false;
  try {
    await persistCompletedMatch(game, fake.store);
  } catch {
    staleRejected = true;
  }
  assert(
    staleRejected && !Object.keys(fake.state().games).length,
    "Stale snapshot rejected"
  );
  game.teams.RED[0].wins = 2;
  await persistCompletedMatch(game, fake.store);
  game.gameWinner = Team.BLUE;
  let conflictRejected = false;
  try {
    await persistCompletedMatch(game, fake.store);
  } catch {
    conflictRejected = true;
  }
  assert(
    conflictRejected && fake.state().stats["red-1"].wins === 3,
    "Existing result cannot be replaced by a different winner"
  );
});

test("missing default season stats are created within the match transaction", async () => {
  const { game, blue } = gameFixture();
  Object.assign(blue, {
    elo: 1000,
    wins: 0,
    losses: 0,
    winStreak: 0,
    loseStreak: 0,
    biggestWinStreak: 0,
    biggestLosingStreak: 0,
  });
  const fake = fakeStore("blue-1");
  fake.failAt(1);
  let failed = false;
  try {
    await persistCompletedMatch(game, fake.store);
  } catch {
    failed = true;
  }
  assert(
    failed && !fake.state().stats["blue-1"],
    "Failed stats initialization must not persist outside transaction"
  );
  fake.failAt(0);
  await persistCompletedMatch(game, fake.store);
  assert(
    fake.state().stats["blue-1"].losses === 1,
    "New season stats must be initialized then applied only once"
  );
  await persistCompletedMatch(game, fake.store);
  assert(
    fake.state().stats["blue-1"].losses === 1,
    "Retry must not initialize or increment a second time"
  );
});

test("completed matches save scenario ID/version and public result without raw responses", async () => {
  const { game } = gameFixture();
  const original = game.scenarios;
  (game as any).scenarios = new ScenarioCoordinator(
    game,
    new ScenarioRegistry([
      {
        id: "fixture",
        version: 2,
        name: "Test",
        description: "Test",
        category: "team-formation",
        stage: "teams",
        capabilities: { teams: true },
        enabled: true,
        implementation: { publicResult: () => ({ summary: "balanced" }) },
      },
    ])
  );
  try {
    game.announced = false;
    game.isFinished = false;
    game.scenarios.configure("fixture", { safe: "value" });
    game.announced = true;
    game.scenarios.confirmAnnouncement();
    game.scenarios.markReady({
      secretAnswer: "must never appear in match record",
    });
    game.scenarios.complete();
    game.isFinished = true;
    const fake = fakeStore();
    const saved = await persistCompletedMatch(game, fake.store);
    assert(
      saved.scenarioId === "fixture" && saved.scenarioVersion === 2,
      "scenario metadata stored"
    );
    assert(
      (saved.scenarioMetadata as any)?.publicResult?.summary === "balanced",
      "public summary persisted"
    );
    assert(
      !JSON.stringify(saved.scenarioMetadata).includes("secretAnswer"),
      "private answers omitted"
    );
  } finally {
    game.reset();
    (game as any).scenarios = original;
  }
});

test("organiser-selected No Elo persists its own reason without awarding rating", async () => {
  const { game } = gameFixture();
  game.organiserNoElo = true;
  game.noElo = true;
  const fake = fakeStore();
  const result = await persistCompletedMatch(game, fake.store);
  assert(result.organiserNoElo === true, "explicit selection stored on match");
  assert(result.eloRated === false, "no rating when organiser selected No Elo");
  assert(
    result.unratedReason === "ORGANISER_SELECTED",
    "organiser reason overrides low attendance"
  );
  assert(result.scenarioId === null, "normal game has no scenario");
  assert(
    fake.state().histories.length === 0,
    "unrated game never writes Elo history"
  );
  assert(fake.state().stats["red-1"].wins === 3, "match results still count");
});

test("relaxed and low-attendance unrating stays automatic without organiser flag", async () => {
  const { game } = gameFixture();
  game.organiserNoElo = false;
  game.refreshNoElo();
  const low = fakeStore();
  const lowRecord = await persistCompletedMatch(game, low.store);
  assert(
    lowRecord.unratedReason === "LOW_PLAYER_COUNT",
    "low attendance automatic reason"
  );
  assert(!lowRecord.eloRated, "low attendance unrated");

  const { game: relaxedGame } = gameFixture();
  relaxedGame.isRelaxedSeason = true;
  relaxedGame.refreshNoElo();
  const relaxed = fakeStore(undefined, "RELAXED");
  const relaxedRecord = await persistCompletedMatch(relaxedGame, relaxed.store);
  assert(
    relaxedRecord.unratedReason === "RELAXED_SEASON",
    "relaxed season reason"
  );
  assert(!relaxedRecord.eloRated, "relaxed season unrated");
});

test("unrated game records statistics but does not create Elo history", async () => {
  const { game } = gameFixture();
  game.noElo = true;
  const fake = fakeStore();
  await persistCompletedMatch(game, fake.store);
  assert(fake.state().participations.length === 2, "Participation saved");
  assert(fake.state().histories.length === 0, "No unrated Elo history");
  assert(
    fake.state().stats["red-1"].elo === 1000 &&
      fake.state().stats["blue-1"].elo === 1000,
    "Both teams' unrated Elo unchanged"
  );
  assert(
    fake.state().stats["red-1"].wins === 3 &&
      fake.state().stats["blue-1"].losses === 2,
    "Unrated match still increments results"
  );
});
