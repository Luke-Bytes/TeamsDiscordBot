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
import StatsCommand from "../../src/commands/StatsCommand";
import { loadMatchHistory } from "../../src/logic/matchHistory/MatchHistory";
import { Channels } from "../../src/Channels";
import { createChatInputInteraction } from "../framework/mocks";

export async function readyMatch(
  players: Player[],
  day: number,
  register = false
) {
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
    const history = await loadMatchHistory(players[0].id, s.id, s.type);
    const firstElo = firstStats.find((p) => p.playerId === players[0].id)!.elo;
    const secondElo = stats.find((p) => p.playerId === players[0].id)!.elo;
    equal(
      history.matches.map((m) => m.eloChange),
      [secondElo - firstElo, firstElo - 1000],
      "History uses saved checkpoint deltas"
    );
    equal(
      history.matches.map((m) => m.result),
      ["loss", "win"],
      "Newest first"
    );
    equal(
      history.matches.map((m) => m.ign),
      [players[0].latestIGN, players[0].latestIGN],
      "Historical IGN survives rename"
    );
    equal(
      [history.wins, history.losses, history.captains],
      [1, 1, 2],
      "Participation summary"
    );
  } finally {
    restoreMinecraft();
    await CurrentGameManager.resetCurrentGame();
  }
});

test("detailed stats exclude unrated Double Elo wins and retain legacy flags", async () => {
  const s = await season(300);
  const winner = await player(308);
  const loser = await player(309);
  const gameIds = ["true", "false", "null", "missing"].map(
    (flag) => "stats-rating-" + flag
  );
  await db.game.createMany({
    data: gameIds.map((id, i) => ({
      id,
      seasonId: s.id,
      finished: true,
      startTime: new Date(Date.UTC(2026, 0, i + 1, 18)),
      endTime: new Date(Date.UTC(2026, 0, i + 1, 19)),
      settings: {
        map: "DUELSTAL",
        organiserBannedClasses: [],
        sharedCaptainBannedClasses: [],
        modifiers: [],
        delayedBan: 0,
      },
      winner: Team.RED,
      doubleElo: true,
      eloRated: [true, false, null, true][i],
      organiser: "Fixture",
      host: "Fixture",
      participantsIGNs: [winner.latestIGN!, loser.latestIGN!],
    })),
  });
  await db.game.update({
    where: { id: gameIds[3] },
    data: { eloRated: { unset: true } },
  });
  await db.gameParticipation.createMany({
    data: gameIds.flatMap((gameId) => [
      {
        gameId,
        seasonId: s.id,
        playerId: winner.id,
        ignUsed: winner.latestIGN!,
        team: Team.RED,
      },
      {
        gameId,
        seasonId: s.id,
        playerId: loser.id,
        ignUsed: loser.latestIGN!,
        team: Team.BLUE,
      },
    ]),
  });
  await db.playerStats.create({
    data: { playerId: winner.id, seasonId: s.id, wins: 4, elo: 1050 },
  });
  const previousChannel = Channels.botCommands;
  try {
    Channels.botCommands = { id: "stats-test" } as any;
    const interaction = createChatInputInteraction(winner.discordSnowflake, {
      channelId: "stats-test",
      integers: { season: s.number },
      booleans: { detailed: true },
    });
    Object.assign(interaction.user, {
      tag: "Fixture",
      displayAvatarURL: () => "https://cdn.discordapp.com/embed/avatars/0.png",
    });
    (interaction as any).client = { users: { fetch: async () => null } };
    const previousFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(null, { status: 503 });
      await new StatsCommand().execute(interaction);
    } finally {
      globalThis.fetch = previousFetch;
    }
    const fields = interaction.replies.find((r) => r.type === "editReply")
      ?.payload?.embeds?.[0]?.data.fields;
    equal(
      fields?.find((f: any) => f.name === "Double Elo Wins")?.value,
      "3",
      "Rated, null and missing flags count, false does not"
    );
    equal(
      fields?.find((f: any) => f.name === "Wins")?.value,
      "4",
      "All wins still count"
    );
    const recap = await loadSeasonRecapData(s.number);
    equal(
      recap.games.filter((g) => g.doubleElo && g.eloRated !== false).length,
      3,
      "Recap passes through rating classification"
    );
    await db.eloHistory.createMany({
      data: [
        { gameId: gameIds[0], seasonId: s.id, playerId: winner.id, elo: 1017 },
        { gameId: gameIds[2], seasonId: s.id, playerId: winner.id, elo: 1034 },
      ],
    });
    const history = await loadMatchHistory(winner.id, s.id, s.type);
    equal(
      history.matches.map((m) => m.rated ?? "unknown"),
      ["unknown", true, false, true],
      "Legacy missing flag distinguished from explicit true"
    );
    equal(
      history.matches.map((m) => m.eloChange ?? "unknown"),
      ["unknown", 17, "unknown", 17],
      "Checkpoint continuity across unrated game"
    );
    equal(
      history.matches.map((m) => m.doubleElo),
      [false, true, false, true],
      "Only known rated games show Double Elo"
    );
    equal(history.wins, 4, "Unrated and ambiguous games count toward outcomes");
  } finally {
    Channels.botCommands = previousChannel;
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
    const rolledBackStats = await db.playerStats.findMany({
      where: { seasonId: s.id },
    });
    equal(
      rolledBackStats.length,
      players.length,
      "Original statistics rows survive rollback"
    );
    check(
      rolledBackStats.every(
        (p) => p.elo === 1000 && p.wins === 0 && p.losses === 0
      ),
      "Stats rolled back"
    );
    const saved = await db.game.saveGameFromInstance(game);
    equal(saved.eloRated, false, "Relaxed game unrated");
    equal(saved.unratedReason, "RELAXED_SEASON", "Unrated reason");
    const history = await loadMatchHistory(players[0].id, s.id, s.type);
    equal(history.matches.length, 1, "Relaxed match appears in history");
    equal(history.matches[0].rated, false, "Relaxed history is unrated");
    equal(history.matches[0].eloChange, undefined, "No fabricated Elo");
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
