import { AnniClass, AnniMap, Team } from "@prisma/client";
import { executeAiTool } from "../../src/ai/AiTools";
import { Channels } from "../../src/Channels";
import FixGameCommand from "../../src/commands/FixGameCommand";
import RestartCommand from "../../src/commands/RestartCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import { ConfigManager } from "../../src/ConfigManager";
import { GameInstance } from "../../src/database/GameInstance";
import { PlayerInstance } from "../../src/database/PlayerInstance";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { cleanUpAfterGame } from "../../src/logic/GameEndCleanUp";
import { MatchRecoveryGate } from "../../src/logic/MatchRecoveryGate";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import {
  db,
  test,
  equal,
  check,
  player,
  season,
  rejects,
} from "./mongoFixtures";

async function repair(
  fix: FixGameCommand,
  guild: any,
  group: string,
  sub: string,
  fields: Record<string, string>,
  expected = "Applied:"
) {
  let response: any;
  await fix.execute({
    guild,
    guildId: guild.id,
    user: { id: "integration-organiser" },
    options: {
      getSubcommandGroup: () => group,
      getSubcommand: () => sub,
      getString: (key: string) =>
        fields[key] ?? (key === "reason" ? "Integration recovery" : null),
      getUser: (key: string) => ({ id: fields[key] }),
    },
    reply: async (payload: any) => {
      response = payload;
      return { resource: { message: { id: "repair-preview" } } };
    },
  } as any);
  if (!response?.components?.length) {
    check(
      response?.content?.includes(expected),
      "Expected repair rejection at preview"
    );
    return;
  }
  const customId = response.components[0].components[0].data.custom_id;
  const button: any = {
    guild,
    guildId: guild.id,
    user: { id: "integration-organiser" },
    message: { id: "repair-preview" },
    customId,
    deferUpdate: async () => {
      button.deferred = true;
    },
    editReply: async (payload: any) => {
      response = payload;
    },
  };
  await fix.handleButtonPress(button);
  check(
    response?.content?.includes(expected),
    "Expected repair confirmation outcome"
  );
}

for (const unrated of [false, true]) {
  test(
    unrated
      ? "repaired No Elo match persists exact participation and survives leaderboard posting failure"
      : "repaired ranked match persists exact Elo and survives leaderboard retrieval failure",
    async () => {
      const number = unrated ? 602 : 601;
      const s = await season(number);
      const players = await Promise.all(
        Array.from({ length: 20 }, (_, i) => player((unrated ? 620 : 600) + i))
      );
      const game = GameInstance.getInstance();
      const oldTeam = TeamCommand.instance;
      const config = ConfigManager.getConfig();
      const original = {
        roles: DiscordUtil.batchRemoveRoleFromMembers,
        voice: DiscordUtil.batchMoveMembersToChannel,
        messages: DiscordUtil.cleanUpAllChannelMessages,
        feed: Channels.gameFeed,
        restart: RestartCommand.prototype.restartBot,
        findMany: db.playerStats.findMany,
        warn: console.warn,
      };
      const guild = {
        id: "repair-integration-guild",
        members: {
          fetch: async () => ({
            roles: { cache: new Map([[config.roles.organiserRole, true]]) },
          }),
        },
        roles: {
          cache: new Map([[config.roles.captainRole, { members: new Map() }]]),
        },
      } as any;
      const effects: string[] = [];
      const warnings: string[] = [];
      let retrieval = 0;
      let posting = 0;
      let mandatoryFailure = !unrated;
      DiscordUtil.batchRemoveRoleFromMembers = async () => {
        effects.push("roles");
        if (mandatoryFailure)
          throw new Error("Synthetic mandatory role failure");
      };
      DiscordUtil.batchMoveMembersToChannel = async () => {
        effects.push("voice");
      };
      DiscordUtil.cleanUpAllChannelMessages = async () => {
        effects.push("messages");
      };
      RestartCommand.prototype.restartBot = () => {
        effects.push("restart");
      };
      Channels.gameFeed = {
        guild,
        send: async (payload: any) => {
          if (payload?.embeds?.length) {
            posting++;
            if (unrated) throw new Error("Synthetic leaderboard post failure");
          }
          return { id: "synthetic-message" };
        },
      } as any;
      db.playerStats.findMany = (async (args: any) => {
        if (
          args?.take === 10 &&
          args?.where?.seasonId === s.id &&
          args?.select?.player
        ) {
          retrieval++;
          if (!unrated)
            throw new Error("Synthetic leaderboard retrieval failure");
        }
        return original.findMany.call(db.playerStats, args);
      }) as typeof original.findMany;
      console.warn = (...args: any[]) => {
        warnings.push(args.map(String).join(" "));
        original.warn(...args);
      };
      try {
        game.beginConfirmedAnnouncement();
        game.startTime = new Date(Date.now() + 60_000);
        game.settings.map = AnniMap.ARID1V1;
        const roster = await Promise.all(
          players.map(async (p) => {
            const instance = await PlayerInstance.byDiscordSnowflake(
              p.discordSnowflake
            );
            instance.ignUsed = p.latestIGN!;
            return instance;
          })
        );
        game.teams.UNDECIDED = roster;
        // Actual generation has succeeded but the selection marker was lost.
        game.createTeams("elo");
        game.changeHowTeamsDecided(null);
        const intended = [...game.teams.RED, ...game.teams.BLUE];
        equal(intended.length, 20, "Generated all twenty players");
        equal(game.teams.RED.length, 10, "Ten red players");
        equal(game.teams.BLUE.length, 10, "Ten blue players");
        const team = new TeamCommand();
        const fix = new FixGameCommand(team);
        await repair(fix, guild, "teams", "finalise", { method: "ELO" });
        await repair(fix, guild, "bans", "organiser", {
          action: "add",
          class: "SCOUT",
        });
        check(game.hasFinalizedPlayableTeams(), "Repaired teams playable");
        check(
          !game.refreshNoElo(),
          "Full ranked roster starts eligible for Elo"
        );
        if (unrated) {
          game.isDoubleElo = true;
          await repair(fix, guild, "settings", "no-elo", {});
          check(
            game.noElo && game.organiserNoElo && !game.isDoubleElo,
            "No Elo repair applied"
          );
        }
        const red = game.getCaptainOfTeam("RED")!;
        const blue = game.getCaptainOfTeam("BLUE")!;
        const redMvp = game.teams.RED.find((p) => !p.captain)!;
        const blueMvp = game.teams.BLUE.find((p) => !p.captain)!;
        const expected = players.map((p) => {
          const redTeam = game.teams.RED.some((r) => r.playerId === p.id);
          const captain = p.id === red.playerId || p.id === blue.playerId;
          const mvp = p.id === redMvp.playerId || p.id === blueMvp.playerId;
          // Equal 1000-Elo teams: K=round(5+45*exp(-0.5))=32,
          // first win/loss changes Elo by 16; no streak/underdog modifier.
          return {
            playerId: p.id,
            ignUsed: p.latestIGN!,
            team: redTeam ? Team.RED : Team.BLUE,
            captain,
            mvp,
            votedForAMVP: captain,
            elo: unrated
              ? 1000
              : 1000 +
                (redTeam ? 16 : -16) +
                (captain ? config.captainBonus + 1 : 0) +
                (mvp ? config.mvpBonus : 0),
            wins: redTeam ? 1 : 0,
            losses: redTeam ? 0 : 1,
          };
        });
        game.calculateMeanEloAndExpectedScore();
        equal(game.tryBeginGameStart(), "acquired", "Repaired match starts");
        game.completeGameStart();
        game.startTime = new Date("2026-01-06T18:00:00Z");
        game.endTime = new Date("2026-01-06T19:00:00Z");
        game.isFinished = true;
        await game.setGameWinner(Team.RED);
        await repair(fix, guild, "mvp", "add-vote", {
          voter: red.discordSnowflake,
          target: redMvp.discordSnowflake,
        });
        equal(
          game.voteMvp(blue.discordSnowflake, blueMvp.discordSnowflake).error,
          undefined,
          "Ordinary MVP vote follows repair"
        );
        const id = game.gameId!;
        if (!unrated) {
          await rejects(
            cleanUpAfterGame(guild),
            /cleanup requires operator reconciliation/
          );
          equal(
            (await db.game.findUniqueOrThrow({ where: { id } })).cleanupState,
            "PENDING",
            "Mandatory cleanup retains checkpoint"
          );
          equal(game.gameId, id, "Failed mandatory cleanup retains match");
          equal(
            effects.filter((e) => e === "restart").length,
            0,
            "No restart on partial cleanup"
          );
          // Inspect the real durable checkpoint for this fixture, as startup
          // would do before admitting another repair or match.
          const inspectMatch = () =>
            MatchRecoveryGate.inspectPending(async () =>
              (
                await db.game.findMany({
                  where: { id, cleanupState: "PENDING" },
                  select: { id: true },
                })
              ).map((row) => row.id)
            );
          await inspectMatch();
          check(
            MatchRecoveryGate.getBlockReason()?.includes(id),
            "Real pending match blocks repairs"
          );
          await repair(
            fix,
            guild,
            "settings",
            "no-elo",
            {},
            "Persistence or recovery is unresolved"
          );
          check(
            !game.organiserNoElo,
            "Rejected repair cannot change committed classification"
          );
          mandatoryFailure = false;
          await cleanUpAfterGame(guild);
          await inspectMatch();
          equal(
            MatchRecoveryGate.getBlockReason(),
            null,
            "Completed checkpoint releases recovery gate"
          );
        } else {
          await cleanUpAfterGame(guild);
        }
        const saved = await db.game.findUniqueOrThrow({ where: { id } });
        equal(saved.id, id, "Original match identity persisted");
        equal(saved.winner, Team.RED, "Winner persisted");
        equal(saved.type, "ELO", "Actual generation method preserved");
        equal(saved.eloRated, !unrated, "Rating classification");
        equal(saved.organiserNoElo, unrated, "Explicit organiser No Elo");
        equal(
          saved.unratedReason,
          unrated ? "ORGANISER_SELECTED" : null,
          "Rating reason"
        );
        equal(saved.doubleElo, false, "Double Elo not enabled");
        equal(saved.settings.map, AnniMap.ARID1V1, "Map preserved");
        equal(
          saved.settings.organiserBannedClasses,
          [AnniClass.SCOUT],
          "Repaired ban persisted"
        );
        equal(
          saved.participantsIGNs.slice().sort(),
          players.map((p) => p.latestIGN!).sort(),
          "All registered names persisted once"
        );
        check(
          saved.cleanupState === "COMPLETE" && saved.cleanupCompletedAt,
          "Durable cleanup checkpoint"
        );
        equal(
          await db.game.count({ where: { seasonId: s.id } }),
          1,
          "One persisted match"
        );
        const parts = await db.gameParticipation.findMany({
          where: { gameId: id },
        });
        const stats = await db.playerStats.findMany({
          where: { seasonId: s.id },
        });
        const history = await db.eloHistory.findMany({ where: { gameId: id } });
        equal(parts.length, 20, "Exactly twenty participations");
        equal(stats.length, 20, "Exactly twenty statistics records");
        equal(history.length, unrated ? 0 : 20, "Correct Elo history count");
        for (const p of expected) {
          const part = parts.find((row) => row.playerId === p.playerId);
          check(part, "Participant exists");
          equal(
            [
              part.ignUsed,
              part.team,
              part.captain,
              part.mvp,
              part.votedForAMVP,
            ],
            [p.ignUsed, p.team, p.captain, p.mvp, p.votedForAMVP],
            "Exact participation"
          );
          const stat = stats.find((row) => row.playerId === p.playerId);
          check(stat, "Statistics exist");
          equal(
            [
              stat.elo,
              stat.wins,
              stat.losses,
              stat.winStreak,
              stat.loseStreak,
              stat.biggestWinStreak,
              stat.biggestLosingStreak,
            ],
            [p.elo, p.wins, p.losses, p.wins, p.losses, p.wins, p.losses],
            "Exact statistics after cleanup"
          );
          if (!unrated)
            equal(
              history.find((row) => row.playerId === p.playerId)?.elo,
              p.elo,
              "Exact Elo history"
            );
        }
        const caller = {
          guildId: guild.id,
          discordUserId: players[0].discordSnowflake,
          verifyMembership: async () => ({ member: true, organiser: false }),
        };
        const captainRanking = (await executeAiTool(
          "get_statistical_ranking",
          JSON.stringify({
            metric: "captain_win_rate",
            scope: "season",
            season: number,
          }),
          caller
        )) as any;
        const mvpRanking = (await executeAiTool(
          "get_statistical_ranking",
          JSON.stringify({
            metric: "mvps",
            scope: "season",
            season: number,
            limit: 2,
          }),
          caller
        )) as any;
        equal(
          [
            captainRanking.status,
            captainRanking.population,
            captainRanking.entries.map((p: any) => [p.value, p.denominator]),
          ],
          [
            "ok",
            2,
            [
              [100, 1],
              [0, 1],
            ],
          ],
          "Repaired completed captain records ranked from persisted winner"
        );
        equal(
          [
            mvpRanking.status,
            mvpRanking.population,
            mvpRanking.entries.map((p: any) => [p.value, p.rank, p.tied]),
          ],
          [
            "ok",
            20,
            [
              [1, 1, 2],
              [1, 1, 2],
            ],
          ],
          "Repaired MVP awards share first position"
        );
        check(retrieval > 0, "Leaderboard retrieval reached after persistence");
        equal(
          posting,
          unrated ? 1 : 0,
          "Expected posting failure or skipped posting"
        );
        check(
          warnings.some((w) => w.includes("operation=shutdown.leaderboard")),
          "Optional failure logged"
        );
        check(
          effects.includes("roles") &&
            effects.includes("voice") &&
            effects.includes("messages"),
          "Mandatory cleanup executed"
        );
        equal(
          effects.filter((e) => e === "restart").length,
          1,
          "Restart requested only after successful cleanup"
        );
        equal(game.getPlayers().length, 0, "Roster reset");
        check(
          !game.announced &&
            !game.organiserNoElo &&
            game.getLifecycleToken() !== id,
          "No repaired state leaks into next game"
        );
      } finally {
        DiscordUtil.batchRemoveRoleFromMembers = original.roles;
        DiscordUtil.batchMoveMembersToChannel = original.voice;
        DiscordUtil.cleanUpAllChannelMessages = original.messages;
        Channels.gameFeed = original.feed;
        RestartCommand.prototype.restartBot = original.restart;
        db.playerStats.findMany = original.findMany;
        console.warn = original.warn;
        await MatchRecoveryGate.inspectPending(async () => []);
        await CurrentGameManager.resetCurrentGame();
        TeamCommand.instance = oldTeam;
      }
    }
  );
}
