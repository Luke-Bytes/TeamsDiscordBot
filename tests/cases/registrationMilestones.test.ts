import { Team } from "@prisma/client";
import {
  isRedemption,
  RegistrationMilestones,
} from "../../src/logic/RegistrationMilestones";
import { prismaClient } from "../../src/database/prismaClient";
import { assert, assertEqual } from "../framework/assert";
import { test } from "../framework/test";

const base = {
  playerId: "player",
  statsSeasonId: "season",
  wins: 10,
  losses: 10,
  elo: 1010,
  winStreak: 0,
  loseStreak: 0,
  biggestLosingStreak: 7,
};

const results = (wins: boolean[]) =>
  wins.map((win, index) => ({
    team: Team.RED,
    game: {
      winner: win ? Team.RED : Team.BLUE,
      endTime: new Date(100_000 - index * 1000),
    },
  }));

test("Registration streak milestones are exact and deterministic at 3, 5 and 7", async () => {
  const cases = [
    [3, "Someone's warming up. 🔥", "Surely this one.."],
    [
      5,
      "The plot armour is getting suspicious..",
      "The comeback arc starts now",
    ],
    [
      7,
      "Please leave some elo for everyone else",
      "Statistically, things can only get more interesting.",
    ],
  ] as const;
  const tracker = new RegistrationMilestones(async () => {
    throw new Error("Streak milestones should not need history");
  });
  for (const [streak, win, loss] of cases) {
    assertEqual(
      (await tracker.getLines({ ...base, winStreak: streak }, true)).join(""),
      win,
      "Win streak"
    );
    assertEqual(
      (await tracker.getLines({ ...base, loseStreak: streak }, false)).join(""),
      loss,
      "Loss streak, including Relaxed"
    );
  }
  for (const streak of [0, 2, 4, 6, 8, 10]) {
    assertEqual(
      (await tracker.getLines({ ...base, winStreak: streak }, true)).length,
      0,
      "Not a milestone"
    );
    assertEqual(
      (await tracker.getLines({ ...base, loseStreak: streak }, true)).length,
      0,
      "Not a loss milestone"
    );
  }
});

test("Registration milestones suppress repeated unchanged stats and permit a new milestone or season", async () => {
  const tracker = new RegistrationMilestones();
  const stats = { ...base, winStreak: 3 };
  assertEqual(
    (await tracker.getLines(stats, true)).length,
    1,
    "First registration"
  );
  assertEqual(
    (await tracker.getLines(stats, true)).length,
    0,
    "Repeated registration"
  );
  assertEqual(
    (await tracker.getLines({ ...stats, playerId: "other" }, true)).length,
    1,
    "Independent player"
  );
  assertEqual(
    (await tracker.getLines({ ...stats, wins: 15 }, true)).length,
    1,
    "New occurrence after playing"
  );
  assertEqual(
    (await tracker.getLines({ ...stats, statsSeasonId: "new-season" }, true))
      .length,
    1,
    "New season"
  );
});

test("Registration factory reset requires exact Ranked Elo and at least one played game", async () => {
  const tracker = new RegistrationMilestones();
  const stats = { ...base, elo: 1000, wins: 0, losses: 1 };
  assertEqual(
    (await tracker.getLines({ ...stats, losses: 0 }, true)).length,
    0,
    "Fresh player"
  );
  assertEqual(
    (await tracker.getLines(stats, false)).length,
    0,
    "Relaxed player"
  );
  assertEqual(
    (await tracker.getLines({ ...stats, elo: 999.9 }, true)).length,
    0,
    "Not exactly 1000"
  );
  assertEqual(
    (await tracker.getLines(stats, true)).join(""),
    "Somehow, we're back where we started.",
    "Ranked player"
  );
  assertEqual(
    (await tracker.getLines(stats, true)).length,
    0,
    "Not repeated on re-registration"
  );
});

test("Registration redemption requires one win immediately after five or more verified losses", async () => {
  assert(
    isRedemption(results([true, false, false, false, false, false])),
    "Five losses"
  );
  assert(
    isRedemption(results([true, false, false, false, false, false, false])),
    "Six losses"
  );
  assert(
    !isRedemption(results([true, false, false, false, false, true])),
    "Four losses"
  );
  assert(
    !isRedemption(results([true, true, false, false, false, false, false])),
    "Second win"
  );
  assert(
    !isRedemption(results([false, false, false, false, false, false])),
    "No win"
  );
  assert(!isRedemption(results([true, false, false])), "Insufficient evidence");
  const tied = results([true, false, false, false, false, false, true]);
  tied[6].game.endTime = tied[5].game.endTime;
  assert(!isRedemption(tied), "Ambiguous order");
  let reads = 0;
  const tracker = new RegistrationMilestones(async () => {
    reads++;
    return results([true, false, false, false, false, false]);
  });
  const stats = { ...base, winStreak: 1 };
  assertEqual(
    (await tracker.getLines(stats, true)).join(""),
    "The redemption arc has begun.",
    "Confirmed"
  );
  assertEqual(
    (await tracker.getLines(stats, true)).length,
    0,
    "Repeated registration"
  );
  assertEqual(reads, 1, "No repeat lookup");
  const unavailable = new RegistrationMilestones(async () => {
    throw new Error("unavailable");
  });
  assertEqual(
    (await unavailable.getLines({ ...stats, elo: 1000 }, true)).join(""),
    "Somehow, we're back where we started.",
    "History failure does not hide known milestone"
  );
});

test("Registration redemption reads only recent completed results for the registered player's season", async () => {
  const original = prismaClient.gameParticipation;
  try {
    let query: any;
    (prismaClient as any).gameParticipation = {
      findMany: async (args: any) => {
        query = args;
        return results([true, false, false, false, false, false]);
      },
    };
    const tracker = new RegistrationMilestones();
    await tracker.getLines({ ...base, winStreak: 1 }, true);
    assertEqual(query.where.playerId, base.playerId, "Player filter");
    assertEqual(
      query.where.seasonId,
      base.statsSeasonId,
      "Participation season"
    );
    assertEqual(query.where.game.seasonId, base.statsSeasonId, "Match season");
    assertEqual(query.where.game.finished, true, "Finished only");
    assertEqual(query.take, 7, "Bounded history");
    assertEqual(query.orderBy.game.endTime, "desc", "Most recent first");
  } finally {
    (prismaClient as any).gameParticipation = original;
  }
});
