import { Prisma, Team } from "@prisma/client";
import { Guild } from "discord.js";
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
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { cleanUpAfterGame } from "../../src/logic/GameEndCleanUp";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { Channels } from "../../src/Channels";
import { ConfigManager } from "../../src/ConfigManager";
import RestartCommand from "../../src/commands/RestartCommand";
import {
  loadTeamCorrection,
  commitTeamCorrection,
  CorrectionTransaction,
} from "../../src/database/LastGameTeamCorrection";
import { generatePersonalSeasonWrapped } from "../../src/logic/seasonRecap/PersonalSeasonWrapped";
import { SeasonService } from "../../src/database/SeasonService";
import { loadMatchHistory } from "../../src/logic/matchHistory/MatchHistory";

test("match generated teams cleanup recovery correction and game limit rollover", async () => {
  const s = await season(303);
  const players = await Promise.all([320, 321, 322, 323].map((n) => player(n)));
  mockMinecraft([320, 321, 322, 323].map((n) => [n, "Player" + n]));
  const game = GameInstance.getInstance();
  game.beginConfirmedAnnouncement();
  const original = {
    roles: DiscordUtil.batchRemoveRoleFromMembers,
    voice: DiscordUtil.batchMoveMembersToChannel,
    messages: DiscordUtil.cleanUpAllChannelMessages,
    feed: Channels.gameFeed,
    announcements: Channels.announcements,
    restart: RestartCommand.prototype.restartBot,
  };
  const effects: string[] = [];
  let fail = true;
  const config = ConfigManager.getConfig();
  DiscordUtil.batchRemoveRoleFromMembers = async (_guild, roleId) => {
    effects.push(`role:${roleId}`);
    if (fail && roleId === config.roles.blueTeamRole)
      throw Object.assign(new Error("Synthetic Discord role failure"), {
        code: 50013,
      });
  };
  DiscordUtil.batchMoveMembersToChannel = async (_guild, channelId) => {
    effects.push(`voice:${channelId}`);
    if (fail && channelId === config.channels.blueTeamVC)
      throw Object.assign(new Error("Synthetic Discord voice failure"), {
        code: 50013,
      });
  };
  DiscordUtil.cleanUpAllChannelMessages = async () => {
    effects.push("messages");
  };
  Channels.gameFeed = {
    send: async (payload: any) => {
      if (payload?.embeds) {
        effects.push("leaderboard");
        if (fail)
          throw Object.assign(
            new Error("Synthetic leaderboard delivery failure"),
            { code: 50013 }
          );
      }
      effects.push("feed");
      return { id: "synthetic-feed" };
    },
  } as any;
  Channels.announcements = {
    send: async () => {
      effects.push("announcement");
      return { id: "synthetic-announcement" };
    },
  } as any;
  RestartCommand.prototype.restartBot = () => {
    effects.push("restart");
  };
  const guild = {
    roles: {
      cache: new Map([
        [ConfigManager.getConfig().roles.captainRole, { members: new Map() }],
      ]),
    },
  } as unknown as Guild;
  try {
    for (const p of players)
      equal(
        (await game.addPlayerByDiscordId(p.discordSnowflake, p.latestIGN!))
          .error,
        false,
        "Roster registration"
      );
    game.createTeams("elo");
    game.changeHowTeamsDecided("ELO");
    equal(
      [
        game.teams.RED.length,
        game.teams.BLUE.length,
        game.teams.UNDECIDED.length,
      ],
      [2, 2, 0],
      "Generated balanced roster"
    );
    equal(
      game.getPlayers().filter((p) => p.captain).length,
      2,
      "Generated captains"
    );
    const red = game.teams.RED.find((p) => !p.captain)!;
    const blue = game.teams.BLUE.find((p) => !p.captain)!;
    game.calculateMeanEloAndExpectedScore();
    equal(game.tryBeginGameStart(), "acquired", "Start acquired");
    game.completeGameStart();
    game.startTime = new Date("2026-01-04T18:00:00Z");
    game.endTime = new Date("2026-01-04T19:00:00Z");
    game.isFinished = true;
    await game.setGameWinner(Team.RED);
    const id = game.gameId!;
    await rejects(
      cleanUpAfterGame(guild),
      /cleanup requires operator reconciliation/
    );
    equal(
      effects.filter(
        (effect) => effect.startsWith("role:") || effect.startsWith("voice:")
      ),
      [
        `role:${config.roles.blueTeamRole}`,
        `role:${config.roles.redTeamRole}`,
        `voice:${config.channels.blueTeamVC}`,
        `voice:${config.channels.redTeamVC}`,
      ],
      "Each team cleanup attempted in order despite failures"
    );
    check(
      effects.includes("leaderboard"),
      "Optional leaderboard delivery attempted"
    );
    check(effects.includes("messages"), "Later mandatory cleanup attempted");
    const saved = await db.game.findUniqueOrThrow({ where: { id } });
    equal(
      saved.cleanupState,
      "PENDING",
      "Failed Discord cleanup retains pending checkpoint"
    );
    equal(game.gameId, id, "Failed cleanup retains original game");
    const before = await db.playerStats.findMany({
      where: { seasonId: s.id },
      orderBy: { id: "asc" },
    });
    equal(before.length, 4, "Four stats rows");
    fail = false;
    await cleanUpAfterGame(guild);
    const complete = await db.game.findUniqueOrThrow({ where: { id } });
    check(
      complete.cleanupState === "COMPLETE" && complete.cleanupCompletedAt,
      "Durable cleanup completion"
    );
    equal(
      await db.playerStats.findMany({
        where: { seasonId: s.id },
        orderBy: { id: "asc" },
      }),
      before,
      "Retry does not award stats twice"
    );
    equal(
      await db.game.count({ where: { seasonId: s.id } }),
      1,
      "Retry does not duplicate game"
    );
    equal(game.getPlayers().length, 0, "Completed cleanup resets roster");
    equal(
      effects.filter((e) => e === "restart").length,
      1,
      "Restart requested once only after completed cleanup"
    );
    const tx: CorrectionTransaction = (work) =>
      db.$transaction((t) => work(t as unknown as Prisma.TransactionClient), {
        timeout: 60000,
      });
    const moves = [
      { identifier: red.ignUsed!, team: Team.BLUE },
      { identifier: blue.ignUsed!, team: Team.RED },
    ];
    const options = { seasonNumber: s.number };
    const preview = await tx((t) => loadTeamCorrection(t, moves, options));
    const snapshot = async () => ({
      game: await db.game.findUniqueOrThrow({ where: { id } }),
      parts: await db.gameParticipation.findMany({
        where: { gameId: id },
        orderBy: { id: "asc" },
      }),
      history: await db.eloHistory.findMany({
        where: { gameId: id },
        orderBy: { id: "asc" },
      }),
      stats: await db.playerStats.findMany({
        where: { seasonId: s.id },
        orderBy: { id: "asc" },
      }),
    });
    const originalResult = await snapshot();
    // A real transaction executes all correction writes, then fails before
    // commit. Observe a changed roster inside it before forcing rollback.
    const failBeforeCommit: CorrectionTransaction = (work) =>
      tx(async (t) => {
        await work(t);
        const moved = await t.gameParticipation.findFirstOrThrow({
          where: { gameId: id, ignUsed: red.ignUsed! },
        });
        equal(moved.team, Team.BLUE, "Correction writes reached database");
        throw new Error("Synthetic correction commit failure");
      });
    await rejects(
      commitTeamCorrection(failBeforeCommit, preview, moves, options),
      /Synthetic correction commit failure/
    );
    equal(
      await snapshot(),
      originalResult,
      "Correction rollback preserves all records"
    );

    // An unrelated stats change after preview must not be overwritten.
    const stat = originalResult.stats[0];
    await db.playerStats.update({
      where: { id: stat.id },
      data: { wins: { increment: 1 } },
    });
    const changed = await snapshot();
    await rejects(
      commitTeamCorrection(tx, preview, moves, options),
      /not confirmed/
    );
    equal(
      await snapshot(),
      changed,
      "Stale correction preserves changed stats and roster"
    );
    // Restore only our synthetic fixture to exercise the successful retry.
    await db.playerStats.update({
      where: { id: stat.id },
      data: { wins: stat.wins },
    });
    const refreshed = await tx((t) => loadTeamCorrection(t, moves, options));
    await commitTeamCorrection(tx, refreshed, moves, options);
    const parts = await db.gameParticipation.findMany({
      where: { gameId: id },
    });
    equal(
      parts.find((p) => p.ignUsed === red.ignUsed)?.team,
      Team.BLUE,
      "Corrected losing player"
    );
    equal(
      parts.find((p) => p.ignUsed === blue.ignUsed)?.team,
      Team.RED,
      "Corrected winning player"
    );
    const corrected = await db.playerStats.findMany({
      where: { seasonId: s.id },
      orderBy: { id: "asc" },
    });
    const redId = players.find((p) => p.latestIGN === red.ignUsed)!.id;
    const blueId = players.find((p) => p.latestIGN === blue.ignUsed)!.id;
    equal(
      corrected.find((p) => p.playerId === redId)?.losses,
      1,
      "Corrected loss"
    );
    equal(
      corrected.find((p) => p.playerId === blueId)?.wins,
      1,
      "Corrected win"
    );
    for (const row of corrected)
      equal(
        (
          await db.eloHistory.findFirstOrThrow({
            where: { gameId: id, playerId: row.playerId },
          })
        ).elo,
        row.elo,
        "Corrected history agrees with stats"
      );
    const wrapped = await generatePersonalSeasonWrapped({
      seasonNumber: s.number,
      playerId: blueId,
    });
    equal(wrapped?.summary.wins, 1, "Wrapped reflects correction");
    await rejects(
      generatePersonalSeasonWrapped({
        seasonNumber: s.number,
        playerId: blueId,
        requireCompleted: true,
      }),
      /not completed/
    );
    const history = await loadMatchHistory(blueId, s.id, s.type);
    equal(history.matches[0].result, "win", "History reflects corrected team");
    equal(
      history.matches[0].eloChange,
      corrected.find((p) => p.playerId === blueId)!.elo - 1000,
      "History reflects corrected checkpoint"
    );
    await rejects(
      commitTeamCorrection(tx, preview, moves, options),
      /not confirmed/
    );
    equal(
      await db.playerStats.findMany({
        where: { seasonId: s.id },
        orderBy: { id: "asc" },
      }),
      corrected,
      "Stale preview does not mutate stats"
    );
    await db.season.update({ where: { id: s.id }, data: { gameLimit: 1 } });
    equal(
      await SeasonService.evaluateRollover(false),
      { closed: true, pending: false },
      "Finished game triggers game-limit rollover"
    );
    const next = await SeasonService.requireActiveSeason();
    equal(next.number, 304, "One successor created");
    equal(
      (await db.season.findUniqueOrThrow({ where: { id: s.id } }))
        .successorSeasonId,
      next.id,
      "Persisted successor linkage"
    );
    const closedWrapped = await generatePersonalSeasonWrapped({
      seasonNumber: s.number,
      playerId: blueId,
      requireCompleted: true,
    });
    equal(
      closedWrapped?.summary.wins,
      1,
      "Completed-season Wrapped reflects corrected saved participation"
    );
  } finally {
    DiscordUtil.batchRemoveRoleFromMembers = original.roles;
    DiscordUtil.batchMoveMembersToChannel = original.voice;
    DiscordUtil.cleanUpAllChannelMessages = original.messages;
    Channels.gameFeed = original.feed;
    Channels.announcements = original.announcements;
    RestartCommand.prototype.restartBot = original.restart;
    restoreMinecraft();
    await CurrentGameManager.resetCurrentGame();
  }
});
