import type { PlayerPunishment, Prisma } from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import { PrismaUtils } from "../util/PrismaUtils";

export type PunishmentRecord = Pick<
  PlayerPunishment,
  | "id"
  | "playerId"
  | "reasons"
  | "punishmentDates"
  | "strikeCount"
  | "punishmentExpiry"
>;
export type PunishmentGuard = (
  current: PunishmentRecord | null
) => Promise<boolean>;
export class PunishmentChanged extends Error {}

export function samePunishment(
  a: PunishmentRecord | null,
  b: PunishmentRecord | null
): boolean {
  if (!a || !b) return a === b;
  return (
    a.id === b.id &&
    a.playerId === b.playerId &&
    a.strikeCount === b.strikeCount &&
    a.punishmentExpiry?.getTime() === b.punishmentExpiry?.getTime() &&
    a.reasons.length === b.reasons.length &&
    a.reasons.every((reason, i) => reason === b.reasons[i]) &&
    a.punishmentDates.length === b.punishmentDates.length &&
    a.punishmentDates.every(
      (date, i) => date.getTime() === b.punishmentDates[i].getTime()
    )
  );
}

function conditionalRecord(
  record: PunishmentRecord
): Prisma.PlayerPunishmentWhereUniqueInput {
  return {
    id: record.id,
    playerId: record.playerId,
    reasons: { equals: record.reasons },
    punishmentDates: { equals: record.punishmentDates },
    strikeCount: record.strikeCount,
    ...(record.punishmentExpiry == null
      ? {
          OR: [
            { punishmentExpiry: null },
            { punishmentExpiry: { isSet: false } },
          ],
        }
      : { punishmentExpiry: record.punishmentExpiry }),
  };
}

export async function addPunishment(
  playerId: string,
  reason: string,
  currentDate: Date,
  expiryDate: Date,
  guard?: PunishmentGuard
) {
  return PrismaUtils.withPunishmentAdmission(playerId, async () => {
    const existing = await prismaClient.playerPunishment.findFirst({
      where: { playerId },
    });
    if (guard && !(await guard(existing))) throw new PunishmentChanged();
    if (existing) {
      const updated = await prismaClient.playerPunishment.update({
        where: guard ? conditionalRecord(existing) : { id: existing.id },
        data: {
          reasons: { push: reason },
          strikeCount: { increment: 1 },
          punishmentDates: { push: currentDate },
          punishmentExpiry: expiryDate,
        },
      });
      return { added: true, strikeCount: updated.strikeCount };
    }
    await prismaClient.playerPunishment.create({
      data: {
        playerId,
        reasons: [reason],
        strikeCount: 1,
        punishmentDates: [currentDate],
        punishmentExpiry: expiryDate,
      },
    });
    return { added: false, strikeCount: 1 };
  });
}

export async function removePunishment(
  playerId: string,
  guard?: PunishmentGuard
): Promise<boolean> {
  return PrismaUtils.withPunishmentAdmission(playerId, async () => {
    const existing = await prismaClient.playerPunishment.findFirst({
      where: { playerId },
    });
    if (guard && !(await guard(existing))) throw new PunishmentChanged();
    if (!existing) return false;
    await prismaClient.playerPunishment.update({
      where: guard ? conditionalRecord(existing) : { id: existing.id },
      data: { punishmentExpiry: null },
    });
    return true;
  });
}

/** Exact snapshot CAS also guards against a concurrent expiry cleanup or add. */
export async function expungePunishment(
  existing: PunishmentRecord,
  idx: number
): Promise<void> {
  if (!Number.isSafeInteger(idx) || idx < 0 || !existing.reasons[idx])
    throw new PunishmentChanged();
  const where = conditionalRecord(existing);
  const newReasons = existing.reasons.filter((_, i) => i !== idx);
  const newDates = existing.punishmentDates.filter((_, i) => i !== idx);
  const newStrikeCount = Math.max(0, newReasons.length);
  const removedLatest = idx === existing.reasons.length - 1;
  if (newReasons.length === 0)
    await prismaClient.playerPunishment.delete({ where });
  else
    await prismaClient.playerPunishment.update({
      where,
      data: {
        reasons: newReasons,
        punishmentDates: newDates,
        strikeCount: newStrikeCount,
        punishmentExpiry: removedLatest ? null : existing.punishmentExpiry,
      },
    });
}

export function computePunishmentExpiry(duration: string): Date | null {
  const durationMatch = /^(\d+)([smhd])$/.exec(duration.trim());
  if (!durationMatch) return null;
  const value = parseInt(durationMatch[1]);
  const expiryDate = new Date();
  switch (durationMatch[2]) {
    case "s":
      expiryDate.setSeconds(expiryDate.getSeconds() + value);
      break;
    case "m":
      expiryDate.setMinutes(expiryDate.getMinutes() + value);
      break;
    case "h":
      expiryDate.setHours(expiryDate.getHours() + value);
      break;
    case "d":
      expiryDate.setDate(expiryDate.getDate() + value);
      break;
    default:
      return null;
  }
  return Number.isFinite(expiryDate.getTime()) ? expiryDate : null;
}
