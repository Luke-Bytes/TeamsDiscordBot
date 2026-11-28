import { Prisma, PrismaClient } from "@prisma/client";
import {
  db,
  test,
  equal,
  check,
  player,
  season,
  barrier,
  rejects,
  mockMinecraft,
  restoreMinecraft,
  uuid,
} from "./mongoFixtures";
import { RegistrationIdentity } from "../../src/database/RegistrationIdentity";
import { GameInstance } from "../../src/database/GameInstance";
import { readyMatch } from "./mongoMatches.test";
import {
  persistCompletedMatch,
  MatchStore,
} from "../../src/database/MatchPersistence";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { PrismaUtils } from "../../src/util/PrismaUtils";

test("match concurrent independent clients and lost commit acknowledgement", async () => {
  const s = await season(501);
  const players = await Promise.all([501, 502].map((n) => player(n)));
  const game = await readyMatch(players, 5);
  const writer = new PrismaClient();
  const entered = barrier(),
    release = barrier();
  let intercepted = false;
  let conflictCode: string | undefined;
  const reader = new PrismaClient().$extends({
    query: {
      game: {
        async findUnique({ args, query }) {
          const result = await query(args);
          if (!intercepted) {
            intercepted = true;
            equal(
              result,
              null,
              "Competing transaction sees no committed match"
            );
            entered.release();
            await release.promise;
          }
          return result;
        },
      },
    },
  });
  let lost = false;
  let readBack = false;
  const store: MatchStore = {
    transaction: async <T>(
      work: (tx: Prisma.TransactionClient) => Promise<T>
    ) => {
      await writer.$transaction(work, { timeout: 60000 });
      lost = true;
      throw new Error("Synthetic lost commit acknowledgement");
    },
    findCommitted: async (id) => {
      readBack = true;
      return reader.game.findUnique({ where: { id } });
    },
  };
  const pending = persistCompletedMatch(game, {
    transaction: async (work) => {
      try {
        return await reader.$transaction(
          (tx) => work(tx as unknown as Prisma.TransactionClient),
          { timeout: 60000 }
        );
      } catch (error) {
        conflictCode = (error as { code?: string }).code;
        throw error;
      }
    },
    findCommitted: (id) => writer.game.findUnique({ where: { id } }),
  });
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error("Competing transaction did not reach read barrier");
      }),
    ]);
    const saved = await persistCompletedMatch(game, store);
    check(
      lost && readBack,
      "Actual committed transaction followed by acknowledgement loss"
    );
    equal(saved.id, game.gameId, "Recovered same match");
    release.release();
    equal(
      (await pending).id,
      saved.id,
      "Independent stale transaction returns original match"
    );
    check(
      conflictCode === "P2034" || conflictCode === "P2002",
      "Actual database conflict or unique constraint rejection"
    );
    equal(
      await reader.game.count({ where: { seasonId: s.id } }),
      1,
      "One committed game"
    );
    equal(
      await reader.gameParticipation.count({ where: { gameId: saved.id } }),
      2,
      "No duplicate participations"
    );
    equal(
      await reader.eloHistory.count({ where: { gameId: saved.id } }),
      2,
      "No duplicate Elo history"
    );
    const stats = await reader.playerStats.findMany({
      where: { seasonId: s.id },
    });
    equal(stats.length, 2, "Both statistics rows exist");
    equal(
      stats.find((r) => r.playerId === players[0].id)?.wins,
      1,
      "Winner counted once"
    );
    equal(
      stats.find((r) => r.playerId === players[1].id)?.losses,
      1,
      "Loser counted once"
    );
    for (const row of stats) {
      const history = await reader.eloHistory.findFirstOrThrow({
        where: { playerId: row.playerId, gameId: saved.id },
      });
      equal(history.elo, row.elo, "History and statistics agree");
    }
    game.organiserNoElo = true;
    await rejects(
      persistCompletedMatch(game, store),
      /not confirmed committed/
    );
    equal(
      await reader.game.count({ where: { seasonId: s.id } }),
      1,
      "Changed fingerprint cannot replace match"
    );
  } finally {
    release.release();
    try {
      await pending;
    } finally {
      await Promise.all([writer.$disconnect(), reader.$disconnect()]);
      await CurrentGameManager.resetCurrentGame();
    }
  }
});

test("punishment cleanup actual cutoff and concurrent extension through separate client", async () => {
  const p = await player(510);
  const second = new PrismaClient();
  const rows = await Promise.all(
    [0, 1, 2, 3].map((i) =>
      db.playerPunishment.create({
        data: {
          playerId: p.id,
          reasons: ["Reason" + i],
          strikeCount: 1,
          punishmentDates: [new Date("2000-01-01")],
          punishmentExpiry: new Date("2000-01-01"),
        },
      })
    )
  );
  const delegate = db.playerPunishment;
  const original = delegate.updateMany;
  const entered = barrier(),
    release = barrier();
  let cutoff: Date | undefined;
  let intercepted = false;
  delegate.updateMany = (async (args: any) => {
    if (!intercepted) {
      intercepted = true;
      cutoff = args.where.punishmentExpiry.lte;
      entered.release();
      await release.promise;
    }
    return original.call(delegate, args);
  }) as typeof original;
  const cleanup = PrismaUtils.updatePunishmentsForExpiry();
  try {
    await Promise.race([
      entered.promise,
      cleanup.then(() => {
        throw new Error("Cleanup did not reach conditional write");
      }),
    ]);
    check(cutoff instanceof Date, "Captured production cutoff");
    const times = [-1, 0, 1, 86400000].map(
      (delta) => new Date(cutoff!.getTime() + delta)
    );
    for (const [i, row] of rows.entries()) {
      await second.playerPunishment.update({
        where: { id: row.id },
        data: { punishmentExpiry: times[i] },
      });
    }
    release.release();
    await cleanup;
    const current = await second.playerPunishment.findMany({
      where: { playerId: p.id },
    });
    equal(
      rows.map(
        (r) =>
          current.find((c) => c.id === r.id)?.punishmentExpiry?.getTime() ??
          null
      ),
      [null, null, times[2].getTime(), times[3].getTime()],
      "Inclusive cutoff and newer expiry preserved"
    );
    equal(
      rows.map((r) => current.find((c) => c.id === r.id)?.reasons),
      rows.map((r) => r.reasons),
      "All history preserved"
    );
    check(
      await PrismaUtils.registrationPunishmentError(p.id),
      "Extended ban blocks admission"
    );
  } finally {
    release.release();
    try {
      await cleanup;
    } finally {
      delegate.updateMany = original;
      await second.$disconnect();
    }
  }
});

test("registration concurrent blank profile creation and statistics failure recovery", async () => {
  const s = await season(530);
  const game = GameInstance.getInstance();
  game.beginConfirmedAnnouncement();
  const discord = "100000000000000530";
  const nextDiscord = "100000000000000531";
  mockMinecraft([
    [530, "Player530"],
    [531, "Player531"],
  ]);
  const second = new PrismaClient();
  const stats = db.playerStats;
  const create = stats.create;
  try {
    const prepared = await RegistrationIdentity.prepare(
      discord,
      game.getLifecycleToken(),
      null,
      "Player530"
    );
    check(
      "identity" in prepared,
      "First registration prepared without profile"
    );
    const blank = await second.player.create({
      data: { discordSnowflake: discord, minecraftAccounts: [] },
    });
    const claims = await Promise.all(
      [0, 1].map(() =>
        game.addPlayerByDiscordId(discord, "Player530", prepared.identity)
      )
    );
    equal(
      claims.filter((r) => r.error === false).length,
      1,
      "Exactly one same-user admission"
    );
    equal(
      await second.player.count({ where: { discordSnowflake: discord } }),
      1,
      "Blank profile reused"
    );
    const stored = await second.player.findUniqueOrThrow({
      where: { id: blank.id },
    });
    equal(
      [
        stored.primaryMinecraftAccount,
        stored.latestIGN,
        stored.minecraftAccounts,
      ],
      [uuid(530), "Player530", ["Player530"]],
      "Original profile linked once"
    );
    equal(
      await second.playerStats.count({
        where: { playerId: blank.id, seasonId: s.id },
      }),
      1,
      "One stats row"
    );
    let injected = false;
    stats.create = (async () => {
      injected = true;
      throw new Error("Synthetic statistics failure");
    }) as unknown as typeof create;
    await rejects(
      game.addPlayerByDiscordId(nextDiscord, "Player531"),
      /Synthetic statistics failure/
    );
    check(injected, "Production statistics creation reached");
    const partial = await second.player.findUniqueOrThrow({
      where: { discordSnowflake: nextDiscord },
    });
    equal(
      partial.primaryMinecraftAccount,
      null,
      "No identity persisted before statistics creation"
    );
    equal(
      await second.playerStats.count({ where: { playerId: partial.id } }),
      0,
      "No statistics after failure"
    );
    check(
      !game.getPlayers().some((p) => p.playerId === partial.id),
      "No failed roster admission"
    );
    stats.create = create;
    equal(
      (await game.addPlayerByDiscordId(nextDiscord, "Player531")).error,
      false,
      "Retry reuses partially created profile"
    );
    equal(
      await second.playerStats.count({
        where: { playerId: partial.id, seasonId: s.id },
      }),
      1,
      "Retry creates one stats row"
    );
    equal(
      game
        .getPlayers()
        .map((p) => p.playerId)
        .sort(),
      [blank.id, partial.id].sort(),
      "Both and only eligible players admitted"
    );
  } finally {
    stats.create = create;
    restoreMinecraft();
    game.reset();
    await second.$disconnect();
  }
});
