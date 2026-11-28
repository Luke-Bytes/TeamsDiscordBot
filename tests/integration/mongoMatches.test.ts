import { Prisma, Team } from "@prisma/client";
import {
  db,
  test,
  check,
  equal,
  player,
  season,
  rejects,
  mockMinecraft,
  restoreMinecraft,
} from "./mongoFixtures";
import { GameInstance } from "../../src/database/GameInstance";
import { PlayerInstance } from "../../src/database/PlayerInstance";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import {
  persistCompletedMatch,
  MatchStore,
} from "../../src/database/MatchPersistence";
import {
  loadSeasonRecapData,
  generateSeasonRecap,
} from "../../src/logic/seasonRecap/SeasonRecap";
import { generatePersonalSeasonWrapped } from "../../src/logic/seasonRecap/PersonalSeasonWrapped";
import { buildSeasonRecapModel } from "../../src/logic/seasonRecap/model";
import { DEFAULT_SEASON_RECAP_THRESHOLDS } from "../../src/logic/seasonRecap/types";
import { Player } from "@prisma/client";

export async function readyMatch(players: Player[], day: number, register = false) {
  const game = GameInstance.getInstance();
  game.reset();
  game.beginConfirmedAnnouncement();
  if (register) {
    for (const p of players)
      equal(
        (await game.addPlayerByDiscordId(p.discordSnowflake, p.latestIGN!))
          .error,
        false,
        "Roster registration succeeds"
      );
  } else {
    for (const p of players) {
      const instance = await PlayerInstance.byDiscordSnowflake(
        p.discordSnowflake
      );
      instance.ignUsed = p.latestIGN!;
      game.teams.UNDECIDED.push(instance);
    }
  }
  const roster = [...game.teams.UNDECIDED];
  game.teams.UNDECIDED = [];
  game.teams.RED = roster.slice(0, roster.length / 2);
  game.teams.BLUE = roster.slice(roster.length / 2);
  game.teams.RED[0].captain = true;
  game.teams.BLUE[0].captain = true;
  game.teamsDecidedBy = "RANDOMISED";
  game.calculateMeanEloAndExpectedScore();
  equal(game.tryBeginGameStart(), "acquired", "Start acquired");
  game.completeGameStart();
  game.startTime = new Date(Date.UTC(2026, 0, day, 18));
  game.endTime = new Date(Date.UTC(2026, 0, day, 19));
  game.isFinished = true;
  game.gameWinner = Team.RED;
  return game;
}

test("match ranked consecutive games duplicate completion and historical recap", async () => {
  const s = await season(301);
  const players = await Promise.all([301, 302, 303, 304].map((n) => player(n)));
  mockMinecraft([301, 302, 303, 304].map((n) => [n, "Player" + n]));
  try {
    let game = await readyMatch(players, 1, true);
    const first = await db.game.saveGameFromInstance(game);
    const duplicate = await db.game.saveGameFromInstance(game);
    equal(
      first.id,
      duplicate.id,
      "Duplicate completion returns original record"
    );
    equal(
      await db.game.count({ where: { seasonId: s.id } }),
      1,
      "One persisted game"
    );
    equal(
      await db.gameParticipation.count({ where: { gameId: first.id } }),
      4,
      "Four participations"
    );
    equal(
      await db.eloHistory.count({ where: { gameId: first.id } }),
      4,
      "Four Elo checkpoints"
    );
    const firstStats = await db.playerStats.findMany({
      where: { seasonId: s.id },
    });
    check(
      firstStats.find((p) => p.playerId === players[0].id)!.elo > 1000,
      "Winning Elo increases"
    );
    check(
      firstStats.find((p) => p.playerId === players[3].id)!.elo < 1000,
      "Losing Elo decreases"
    );
    await CurrentGameManager.resetCurrentGame();
    equal(game.getPlayers().length, 0, "Roster cleared");
    game = await readyMatch(players, 2, true);
    game.gameWinner = Team.BLUE;
    const second = await db.game.saveGameFromInstance(game);
    check(first.id !== second.id, "Next match unique ID");
    equal(await db.game.count({ where: { seasonId: s.id } }), 2, "Two games");
    equal(
      await db.gameParticipation.count({ where: { seasonId: s.id } }),
      8,
      "Eight participations"
    );
    equal(
      await db.eloHistory.count({ where: { seasonId: s.id } }),
      8,
      "Eight histories"
    );
    const stats = await db.playerStats.findMany({ where: { seasonId: s.id } });
    check(
      stats.every((p) => p.wins === 1 && p.losses === 1),
      "Each player one win and loss"
    );
    // Compare the second game's pre-Elo with independently captured first-match rows.
    await db.player.update({
      where: { id: players[0].id },
      data: { latestIGN: "Renamed301" },
    });
    const data = await loadSeasonRecapData(s.number);
    equal(
      data.games.map((g) => g.id),
      [first.id, second.id],
      "Historical game order"
    );
    const model = buildSeasonRecapModel(
      data.games,
      data.histories,
      DEFAULT_SEASON_RECAP_THRESHOLDS
    );
    for (const p of firstStats)
      equal(
        model.preEloByGamePlayer.get(second.id + ":" + p.playerId),
        p.elo,
        "Historical Elo progression"
      );
    const recap = await generateSeasonRecap({ seasonNumber: s.number });
    equal(recap.summary.games, 2, "Recap game count");
    equal(recap.summary.players, 4, "Recap player count");
    const wrapped = await generatePersonalSeasonWrapped({
      seasonNumber: s.number,
      playerId: players[0].id,
    });
    check(wrapped, "Wrapped exists");
    equal(
      [
        wrapped.summary.games,
        wrapped.summary.wins,
        wrapped.summary.losses,
        wrapped.summary.finalElo,
      ],
      [2, 1, 1, stats.find((p) => p.playerId === players[0].id)!.elo],
      "Wrapped matches persisted outcomes"
    );
    equal(wrapped.playerName, "Renamed301", "Latest identity displayed");
  } finally {
    restoreMinecraft();
    await CurrentGameManager.resetCurrentGame();
  }
});

test("match transaction rollback after writes and relaxed retry", async () => {
  const s = await season(302, "RELAXED");
  const players = await Promise.all([310, 311].map((n) => player(n)));
  const game = await readyMatch(players, 3);
  const matchId = game.gameId!;
  const store: MatchStore = {
    transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) =>
      db.$transaction(
        async (tx) => {
          await work(tx as unknown as Prisma.TransactionClient);
          throw new Error("Synthetic abort after every write");
        },
        { timeout: 60000 }
      ),
    findCommitted: (id) => db.game.findUnique({ where: { id } }),
  };
  try {
    await rejects(
      persistCompletedMatch(game, store),
      /not confirmed committed/
    );
    equal(
      await db.game.count({ where: { id: matchId } }),
      0,
      "Game rolled back"
    );
    equal(
      await db.gameParticipation.count({ where: { gameId: matchId } }),
      0,
      "Participations rolled back"
    );
    equal(
      await db.eloHistory.count({ where: { gameId: matchId } }),
      0,
      "History rolled back"
    );
    const rolledBackStats = await db.playerStats.findMany({ where: { seasonId: s.id } });
    equal(rolledBackStats.length, players.length, "Original statistics rows survive rollback");
    check(
      rolledBackStats.every(
        (p) => p.elo === 1000 && p.wins === 0 && p.losses === 0
      ),
      "Stats rolled back"
    );
    const saved = await db.game.saveGameFromInstance(game);
    equal(saved.eloRated, false, "Relaxed game unrated");
    equal(saved.unratedReason, "RELAXED_SEASON", "Unrated reason");
    equal(
      await db.gameParticipation.count({ where: { gameId: matchId } }),
      2,
      "Retry persists participations"
    );
    equal(
      await db.eloHistory.count({ where: { gameId: matchId } }),
      0,
      "No relaxed Elo history"
    );
    const stats = await db.playerStats.findMany({ where: { seasonId: s.id } });
    equal(stats.length, players.length, "Every participant has statistics");
    check(
      stats.every((p) => p.elo === 1000 && p.wins + p.losses === 1),
      "Relaxed stats applied exactly once"
    );
  } finally {
    await CurrentGameManager.resetCurrentGame();
  }
});
