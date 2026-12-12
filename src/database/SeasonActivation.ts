import { Prisma, Season, SeasonLifecycleState } from "@prisma/client";
import { prismaClient } from "./prismaClient";

export class SeasonActivationError extends Error {}

export type SeasonActivation = {
  activeId: string;
  targetId: string;
  number: number;
};

function validatePair(active: Season | null, target: Season | null): void {
  if (
    !active ||
    !target ||
    !active.isActive ||
    active.lifecycleState !== SeasonLifecycleState.ACTIVE ||
    target.isActive ||
    target.lifecycleState !== SeasonLifecycleState.CLOSED ||
    target.successorSeasonId !== active.id ||
    target.number >= active.number
  ) {
    throw new SeasonActivationError(
      "Only the immediately preceding closed season can be restored."
    );
  }
}

/** Preview captures the exact pair; confirmation repeats all checks in a transaction. */
export async function previewSeasonActivation(
  active: Season,
  number: number
): Promise<SeasonActivation> {
  const target = await prismaClient.season.findUnique({ where: { number } });
  validatePair(active, target);
  return { activeId: active.id, targetId: target!.id, number };
}

const emptyStats = {
  elo: 1000,
  wins: 0,
  losses: 0,
  winStreak: 0,
  loseStreak: 0,
  biggestWinStreak: 0,
  biggestLosingStreak: 0,
};

export async function restorePreviousSeason(
  tx: Prisma.TransactionClient,
  request: SeasonActivation
): Promise<Season> {
  const active = await tx.season.findUnique({
    where: { id: request.activeId },
  });
  const target = await tx.season.findUnique({
    where: { id: request.targetId },
  });
  validatePair(active, target);
  const latest = await tx.season.findFirst({ orderBy: { number: "desc" } });
  if (
    target!.number !== request.number ||
    latest?.id !== request.activeId ||
    (await tx.season.count({ where: { isActive: true } })) !== 1 ||
    (await tx.season.count({
      where: { lifecycleState: SeasonLifecycleState.CLOSING },
    })) !== 0
  ) {
    throw new SeasonActivationError(
      "Season state changed or another closure is incomplete. Check /season status."
    );
  }

  const where = { seasonId: request.activeId };
  if (
    (await tx.game.count({ where })) ||
    (await tx.gameParticipation.count({ where })) ||
    (await tx.eloHistory.count({ where })) ||
    (await tx.playerStats.count({ where })) !==
      (await tx.playerStats.count({ where: { ...where, ...emptyStats } }))
  ) {
    throw new SeasonActivationError(
      "The current season contains game history or non-default player statistics and cannot be removed."
    );
  }

  // Remove only unused baseline rows and obsolete closure delivery records.
  // Delivered Discord messages and previously unlocked titles are left intact.
  await tx.playerStats.deleteMany({ where: { ...where, ...emptyStats } });
  await tx.seasonAnnouncement.deleteMany({
    where: { seasonId: { in: [request.activeId, request.targetId] } },
  });
  await tx.season.delete({ where: { id: request.activeId } });
  return tx.season.update({
    where: { id: request.targetId },
    data: {
      isActive: true,
      lifecycleState: SeasonLifecycleState.ACTIVE,
      lifecycleToken: null,
      closureReason: null,
      closureRequestedAt: null,
      closedAt: null,
      endDate: null,
      successorSeasonId: null,
      titlesProcessedAt: null,
      recapProcessedAt: null,
      rolloverPending: false,
      firstRolloverAt: null,
      scheduledEndAt: null,
      rolloverDeadline: null,
      gameLimit: null,
      monthLimit: null,
      rankedGameLimit: null,
      rankedMonthLimit: null,
    },
  });
}
