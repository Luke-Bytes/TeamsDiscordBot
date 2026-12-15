import { Guild } from "discord.js";
import { MatchCleanupState } from "@prisma/client";
import { ConfigManager } from "../ConfigManager.js";
import { prismaClient } from "../database/prismaClient";
import { CurrentGameManager } from "../logic/CurrentGameManager";
import { gameFeed } from "../logic/gameFeed/GameFeed";
import { DiscordUtil } from "../util/DiscordUtil";
import { bestEffortPresentation } from "../util/DiscordFailures";
import { LeaderBoardFeed } from "../logic/gameFeed/LeaderBoardFeed";
import { Channels } from "../Channels";
import RestartCommand from "../commands/RestartCommand";
import { Scheduler } from "../util/SchedulerUtil";
import { SeasonService } from "../database/SeasonService";
import { postGameEasterEggs } from "./EasterEggs";
import { normalPickingCleanupChannels } from "./EventPickingOwnership";

export async function cleanUpAfterGame(
  guild: Guild,
  onComplete?: () => Promise<unknown>
) {
  const game = CurrentGameManager.getCurrentGame();
  const token = game.getLifecycleToken();
  const matchId = game.gameId ?? token;
  const cleanupStartedAt = Date.now();
  console.info(`event=match.cleanup game=${matchId} outcome=started`);
  // Authoritative DB commitment must precede potentially partial Discord cleanup.
  // A failed/uncertain commit leaves the in-memory result intact for inspection.
  game.scenarios.assertRuntimeResetSafe();
  await game.countMVPVotes();
  const saved = await prismaClient.game.saveGameFromInstance(game);
  console.info(
    `event=match.persist game=${matchId} outcome=succeeded duration_ms=${Date.now() - cleanupStartedAt}`
  );
  Scheduler.cancel("mapVote");
  Scheduler.cancel("minerushVote");
  const config = ConfigManager.getConfig();
  const blueTeamRoleId = config.roles.blueTeamRole;
  const redTeamRoleId = config.roles.redTeamRole;
  const teamPickingVCId = config.channels.teamPickingVC;
  const blueTeamVCId = config.channels.blueTeamVC;
  const redTeamVCId = config.channels.redTeamVC;
  const roleIds = [blueTeamRoleId, redTeamRoleId];
  const BATCH_SIZE = 5;
  const DELAY_MS = 200;
  const cleanupFailures: string[] = [];

  for (const roleId of roleIds) {
    try {
      await DiscordUtil.batchRemoveRoleFromMembers(
        guild,
        roleId,
        BATCH_SIZE,
        DELAY_MS
      );
    } catch (error) {
      console.error(
        `[match-shutdown] role cleanup failed match=${game.gameId ?? token} role=${roleId}`,
        error
      );
      cleanupFailures.push(`team role ${roleId}`);
    }
  }

  for (const channelId of [blueTeamVCId, redTeamVCId]) {
    try {
      await DiscordUtil.batchMoveMembersToChannel(
        guild,
        channelId,
        teamPickingVCId,
        BATCH_SIZE,
        DELAY_MS
      );
    } catch (error) {
      console.error(
        `[match-shutdown] voice cleanup failed match=${game.gameId ?? token} channel=${channelId}`,
        error
      );
      cleanupFailures.push(`voice channel ${channelId}`);
    }
  }
  gameFeed.removeAllFeedMessages();
  const messageText = `🎉 **The Game is Over!** 🎉\n🏅 **Winning Team:** ${game.gameWinner}\n👏 Thanks for playing everyone, and a special thanks to ${game.host} for hosting!`;

  const flavour = postGameEasterEggs({
    startedAt: game.liveStartedAt,
    endedAt: game.endTime,
    winner: game.gameWinner,
    rated: saved?.eloRated === true,
    redMeanElo: game.redMeanElo,
    blueMeanElo: game.blueMeanElo,
  });
  await DiscordUtil.sendMessage(
    "gameFeed",
    [messageText, ...flavour].join("\n")
  );

  // Do not reset the only in-memory cleanup context yet.
  // Failure handling below must retain the original match token and result.
  await DiscordUtil.sendMessage("gameFeed", "\u200b");
  // Leaderboard publication is not a mandatory cleanup checkpoint. A send
  // failure can be ambiguous, so do not blindly send a duplicate.
  await bestEffortPresentation("shutdown.leaderboard", async () => {
    const leaderboardFeed = new LeaderBoardFeed();
    const leaderboardEmbed = await leaderboardFeed.generateEmbed();
    await Channels.gameFeed.send({ embeds: [leaderboardEmbed] });
  });

  const captainRoleId = config.roles.captainRole;

  try {
    if (!guild.roles?.cache) {
      console.warn(
        "[Cleanup] Guild roles cache unavailable; captain cleanup unverified."
      );
      cleanupFailures.push("captain role cache unavailable");
    } else {
      const captainRole = guild.roles.cache.get(captainRoleId);
      if (captainRole) {
        for (const [, member] of captainRole.members) {
          try {
            await member.roles.remove(captainRole);
            console.log(`Removed Captain role from ${member.user.tag}`);
          } catch (error) {
            console.error(
              `[match-shutdown] captain role cleanup failed match=${game.gameId ?? token}`,
              error
            );
            cleanupFailures.push("captain role");
          }
        }
        console.log("Completed cleaning up captains.");
      } else {
        console.error("Captain role not found.");
        cleanupFailures.push("captain role unavailable");
      }
    }
  } catch (error) {
    console.error("Failed to clean up captains:", error);
    cleanupFailures.push("captain roles");
  }

  const chatChannelIds = [
    config.channels.blueTeamChat,
    config.channels.redTeamChat,
    config.channels.teamPickingChat,
    config.channels.registration,
  ];

  try {
    // Both shutdown commands own the roster queue through this deletion.
    const safeChannels = await normalPickingCleanupChannels(
      guild.id,
      chatChannelIds,
      config.channels.teamPickingChat
    );
    await DiscordUtil.cleanUpAllChannelMessages(guild, safeChannels);
  } catch (error) {
    console.error("Failed to clean up messages:", error);
    cleanupFailures.push("messages");
  }

  if (game.getLifecycleToken() !== token || cleanupFailures.length) {
    throw new Error(
      `Match ${game.gameId ?? token} committed, but cleanup requires operator reconciliation: ${cleanupFailures.join(", ") || "lifecycle changed"}`
    );
  }
  await SeasonService.afterGameSaved();
  // Persist the checkpoint BEFORE resetting the only available match context.
  // If the acknowledgement is lost, read the durable state rather than guessing.
  try {
    const marked = await prismaClient.game.updateMany({
      where: { id: matchId, cleanupState: MatchCleanupState.PENDING },
      data: {
        cleanupState: MatchCleanupState.COMPLETE,
        cleanupCompletedAt: new Date(),
      },
    });
    if (marked.count !== 1) {
      const current = await prismaClient.game.findUnique({
        where: { id: matchId },
      });
      if (current?.cleanupState !== MatchCleanupState.COMPLETE) {
        throw new Error("Cleanup checkpoint not confirmed");
      }
    }
  } catch (error) {
    const current = await prismaClient.game
      .findUnique({ where: { id: matchId } })
      .catch(() => null);
    if (current?.cleanupState !== MatchCleanupState.COMPLETE) {
      console.error(
        `[match-shutdown] checkpoint unknown match=${matchId}`,
        error
      );
      throw new Error(
        `Match ${matchId} external cleanup was attempted but checkpoint is uncertain; operator reconciliation required`
      );
    }
  }
  await CurrentGameManager.resetCurrentGame();
  // Completion delivery is not part of the already-confirmed checkpoint.
  // Attempt it before the existing restart, without reopening a saved match.
  if (onComplete)
    await bestEffortPresentation("shutdown.completion", onComplete);
  console.info(
    `event=match.cleanup game=${matchId} outcome=succeeded duration_ms=${Date.now() - cleanupStartedAt}`
  );
  await new Promise((resolve) => setTimeout(resolve, 10 * 1000));
  const restartCommand = new RestartCommand();
  restartCommand.restartBot();
}
