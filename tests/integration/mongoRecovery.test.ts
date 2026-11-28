import {
  db,
  test,
  check,
  equal,
  season,
  barrier,
  rejects,
} from "./mongoFixtures";
import { SeasonService } from "../../src/database/SeasonService";
import { GameInstance } from "../../src/database/GameInstance";
import { Channels } from "../../src/Channels";

test("season interrupted closure recovery and slow delivery game admission", async () => {
  const closing = await season(430);
  // Simulate the persisted state left by an interruption after creating the
  // successor but before linking it, closing the old season or queuing work.
  await db.season.update({
    where: { id: closing.id },
    data: {
      lifecycleState: "CLOSING",
      lifecycleToken: "synthetic-closure",
      closureReason: "MANUAL",
    },
  });
  const successor = await db.season.create({
    data: {
      number: 431,
      type: "RELAXED",
      isActive: true,
      startDate: new Date(),
    },
  });
  // Invoke the actual recovery routine without starting periodic maintenance.
  const recovery = SeasonService as unknown as {
    recoverClosures(): Promise<void>;
  };
  const original = Channels.announcements;
  const entered = barrier();
  const release = barrier();
  let deliveries = 0;
  Channels.announcements = {
    send: async () => {
      deliveries++;
      if (deliveries === 1) {
        entered.release();
        await release.promise;
      }
      return { id: "recovered-" + deliveries };
    },
  } as any;
  try {
    await recovery.recoverClosures();
    const repaired = await db.season.findUniqueOrThrow({
      where: { id: closing.id },
    });
    equal(
      repaired.successorSeasonId,
      successor.id,
      "Recovery reuses existing successor"
    );
    check(
      repaired.lifecycleState === "CLOSED" &&
        repaired.recapProcessedAt &&
        repaired.titlesProcessedAt,
      "Closure recovered with checkpoints"
    );
    equal(
      await db.season.count({ where: { isActive: true } }),
      1,
      "Recovered sole active season"
    );
    const queued = await db.seasonAnnouncement.count({
      where: { seasonId: closing.id },
    });
    check(queued > 0, "Recovered announcement outbox exists");
    await recovery.recoverClosures();
    equal(
      await db.seasonAnnouncement.count({ where: { seasonId: closing.id } }),
      queued,
      "Recovery is idempotent"
    );
    const delivery = SeasonService.deliverPendingAnnouncements();
    try {
      await Promise.race([
        entered.promise,
        delivery.then(() => {
          throw new Error("Expected a queued announcement");
        }),
      ]);
      let timeout: NodeJS.Timeout | undefined;
      try {
        const admitted = await Promise.race([
          SeasonService.withGameAdmission((active) => {
            GameInstance.getInstance().beginConfirmedAnnouncement();
            return active.id;
          }),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () =>
                reject(new Error("Game admission blocked by Discord delivery")),
              5000
            );
          }),
        ]);
        equal(
          admitted,
          successor.id,
          "Game admission uses recovered successor while delivery waits"
        );
      } finally {
        clearTimeout(timeout);
      }
      await rejects(
        SeasonService.closeActiveSeason("MANUAL", undefined, successor.id),
        /game is announced/
      );
    } finally {
      release.release();
      await delivery;
    }
    equal(
      await db.seasonAnnouncement.count({
        where: { seasonId: closing.id, state: "PENDING" },
      }),
      0,
      "All recovered announcements delivered"
    );
  } finally {
    release.release();
    Channels.announcements = original;
    GameInstance.getInstance().reset();
  }
});
