import { Team } from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import { withTimeout } from "../util/Utils";

type RegistrationStats = {
  playerId: string;
  statsSeasonId: string;
  wins: number;
  losses: number;
  elo: number;
  winStreak: number;
  loseStreak: number;
  biggestLosingStreak: number;
};

type RecentResult = {
  team: Team;
  game: { winner: Team; endTime: Date };
};

const WIN_STREAKS = new Map<number, string>([
  [3, "Someone's warming up. 🔥"],
  [5, "The plot armour is getting suspicious.."],
  [7, "Please leave some elo for everyone else"],
]);

const LOSS_STREAKS = new Map<number, string>([
  [3, "Surely this one.."],
  [5, "The comeback arc starts now"],
  [7, "Statistically, things can only get more interesting."],
]);

export function isRedemption(results: RecentResult[]): boolean {
  if (results.length < 6) return false;
  const times = results.map((result) => result.game.endTime.getTime());
  // An ambiguous timestamp (including the boundary with the seventh row)
  // cannot establish which result immediately preceded the win.
  if (
    times.some(
      (time, index) =>
        !Number.isFinite(time) || (index > 0 && time >= times[index - 1])
    )
  )
    return false;
  return (
    results[0].team === results[0].game.winner &&
    results.slice(1, 6).every((result) => result.team !== result.game.winner)
  );
}

async function loadRecentResults(
  stats: RegistrationStats
): Promise<RecentResult[]> {
  return prismaClient.gameParticipation.findMany({
    where: {
      playerId: stats.playerId,
      seasonId: stats.statsSeasonId,
      game: { finished: true, seasonId: stats.statsSeasonId },
    },
    orderBy: { game: { endTime: "desc" } },
    take: 7,
    select: { team: true, game: { select: { winner: true, endTime: true } } },
  });
}

/** Process-local duplicate suppression; no cosmetic writes to player stats. */
export class RegistrationMilestones {
  private readonly lastSeen = new Map<string, string>();

  constructor(private readonly recentResults = loadRecentResults) {}

  async getLines(stats: RegistrationStats, ranked: boolean): Promise<string[]> {
    if (!stats.statsSeasonId || stats.wins + stats.losses === 0) return [];
    const key = JSON.stringify([
      stats.statsSeasonId,
      stats.wins,
      stats.losses,
      stats.winStreak,
      stats.loseStreak,
      stats.elo,
      ranked,
    ]);
    if (this.lastSeen.get(stats.playerId) === key) return [];
    this.lastSeen.set(stats.playerId, key);

    const lines: string[] = [];
    const streak =
      WIN_STREAKS.get(stats.winStreak) ?? LOSS_STREAKS.get(stats.loseStreak);
    if (streak) lines.push(streak);

    if (
      stats.winStreak === 1 &&
      stats.losses >= 5 &&
      stats.biggestLosingStreak >= 5
    ) {
      // Only a possible redemption needs a bounded, best-effort history read.
      try {
        const results = await withTimeout(this.recentResults(stats), 750);
        if (isRedemption(results)) lines.push("The redemption arc has begun.");
      } catch {
        // Cosmetic history must not cause a successful registration to fail.
      }
    }
    if (ranked && stats.elo === 1000)
      lines.push("Somehow, we're back where we started.");
    return lines;
  }
}
