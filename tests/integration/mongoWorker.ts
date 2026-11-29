import { networkViolations } from "./mongoGuard";
import { PrismaClient } from "@prisma/client";
import {
  db,
  cases,
  check,
  equal,
  rejects,
  CheckFailure,
} from "./mongoFixtures";
import { GameInstance } from "../../src/database/GameInstance";
import { SeasonService } from "../../src/database/SeasonService";
import { inspectQueryPlans } from "./mongoPlans";

// Connectivity and transaction support must be established before any fixture tests.
async function databaseProbe() {
  const second = new PrismaClient();
  try {
    await db.$connect();
    await second.$connect();
    const id = "integration-transaction-probe";
    await rejects(
      db.$transaction(async (tx) => {
        await tx.player.create({
          data: {
            id,
            discordSnowflake: "transaction-probe",
            minecraftAccounts: [],
          },
        });
        throw new Error("Synthetic transaction rollback");
      }),
      /Synthetic transaction rollback/
    );
    equal(
      await second.player.count({ where: { id } }),
      0,
      "Second client sees no aborted record"
    );
    await db.$transaction(async (tx) => {
      await tx.player.create({
        data: {
          id,
          discordSnowflake: "transaction-probe",
          minecraftAccounts: [],
        },
      });
    });
    equal(
      await second.player.count({ where: { id } }),
      1,
      "Second client sees committed record"
    );
    let duplicateCode: string | undefined;
    try {
      await second.player.create({
        data: { discordSnowflake: "transaction-probe", minecraftAccounts: [] },
      });
    } catch (error) {
      duplicateCode = (error as { code?: string }).code;
    }
    equal(duplicateCode, "P2002", "Unique constraint enforced by MongoDB");
    const expected: [string, string[][]][] = [
      [
        "Player",
        [
          ["discordSnowflake"],
          ["latestIGN"],
          ["primaryMinecraftAccount"],
          ["minecraftAccounts"],
        ],
      ],
      [
        "PlayerPunishment",
        [["playerId", "punishmentExpiry"], ["punishmentExpiry"]],
      ],
      ["Game", [["seasonId", "finished"]]],
      [
        "PlayerStats",
        [
          ["playerId", "seasonId"],
          ["seasonId", "elo"],
        ],
      ],
      [
        "GameParticipation",
        [["playerId", "gameId"], ["gameId"], ["seasonId", "playerId"]],
      ],
      [
        "EloHistory",
        [
          ["playerId", "gameId"],
          ["playerId", "seasonId", "createdAt"],
          ["seasonId", "createdAt"],
        ],
      ],
      [
        "EventSignup",
        [
          ["eventId", "discordUserId"],
          ["eventId", "status", "queuedAt"],
          ["discordUserId"],
        ],
      ],
      [
        "SeasonAnnouncement",
        [
          ["seasonId", "kind", "blockIndex"],
          ["state", "createdAt"],
        ],
      ],
    ];
    for (const [collection, keys] of expected) {
      const raw = await db.$runCommandRaw({ listIndexes: collection });
      const indexes = (
        raw.cursor as unknown as {
          firstBatch: { key: Record<string, unknown> }[];
        }
      ).firstBatch;
      for (const key of keys)
        check(
          indexes.some(
            (index) =>
              JSON.stringify(Object.keys(index.key)) === JSON.stringify(key)
          ),
          "Missing expected index " + collection + "." + key.join(".")
        );
    }
    await db.player.delete({ where: { id } });
  } finally {
    await second.$disconnect();
  }
}

import "./mongoIdentity.test";
import "./mongoRegistrationCommands.test";
import "./mongoEvents.test";
import "./mongoMatches.test";
import "./mongoCleanup.test";
import "./mongoSeasons.test";
import "./mongoNaviRankings.test";
import "./mongoRecovery.test";
import "./mongoAdversarialRegression.test";
import "./mongoLifecycleRegression.test";
import "./mongoIdentityOverlap.test";
import "./mongoAnnouncementAck.test";
import "./mongoRepairedMatch.test";
import { registerExploratoryTests } from "./mongoExploratory";

const exploratory = process.env.TEAMS_IT_EXPLORATORY === "1";
if (exploratory) {
  cases.length = 0;
  registerExploratoryTests();
}

cases.unshift({
  name: "database real transactions rollback unique constraints and indexes",
  run: databaseProbe,
});

async function main() {
  let passed = 0;
  try {
    console.log("IT READY real Prisma worker");
    for (const [index, entry] of cases.entries()) {
      try {
        await entry.run();
        check(networkViolations() === 0, "Unexpected external network call");
        if (index === 0 && process.env.TEAMS_IT_INJECT_FAILURE === "1") {
          await db.player.create({
            data: {
              discordSnowflake: "failure-cleanup-probe",
              minecraftAccounts: [],
            },
          });
          throw new CheckFailure(
            "Intentional failure for cleanup verification"
          );
        }
        console.log("IT PASS " + entry.name);
        passed++;
      } catch (error) {
        const detail =
          error instanceof CheckFailure
            ? error.message
            : ((error as { code?: string })?.code ??
              "Unexpected application error");
        console.log("IT FAIL " + entry.name + " - " + detail);
        // Stop rather than run fixtures against a potentially incomplete state.
        break;
      }
    }
    if (passed === cases.length && !exploratory) await inspectQueryPlans();
    check(networkViolations() === 0, "Unexpected external network call during query plans");
  } finally {
    GameInstance.getInstance().reset();
    // No maintenance is started, but rollover can schedule a deadline.
    const timers = SeasonService as unknown as {
      deadlineTimer?: NodeJS.Timeout;
      periodicTimer?: NodeJS.Timeout;
    };
    clearTimeout(timers.deadlineTimer);
    clearInterval(timers.periodicTimer);
    await db.$disconnect();
  }
  console.log("IT TOTAL " + passed + "/" + cases.length + " passed");
  process.exitCode = passed === cases.length ? 0 : 1;
}
void main().catch(() => {
  console.log("IT FAIL worker setup or cleanup");
  process.exitCode = 1;
});
