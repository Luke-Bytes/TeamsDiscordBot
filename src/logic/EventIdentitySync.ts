import { MojangAPI } from "../api/MojangAPI";
import { prismaClient } from "../database/prismaClient";
import { RegistrationIdentity } from "../database/RegistrationIdentity";
import {
  activeIdentitySignups,
  assertUUIDOwner,
  persistVerifiedIdentity,
  sameIdentity,
  type LinkedIdentity,
} from "./EventIdentityRefresh";
import { EventRequestError } from "./EventRequestError";
import { eventTransaction, lockEvent } from "./EventTransaction";

/**
 * Organiser-only operation: callers must authenticate and confirm a different
 * UUID against this exact identity before invoking. Verification is repeated
 * before the live writer queue and retryable transaction; the observation
 * fence and exact stored identity are checked before persistence.
 */
export async function updatePlayerIdentityAndEventSignups(
  player: LinkedIdentity,
  oldUUID: string,
  newUUID: string,
  newUsername: string
): Promise<{ count: number }> {
  if (
    !player.discordSnowflake ||
    !MojangAPI.validUUID(oldUUID) ||
    !MojangAPI.validUUID(newUUID) ||
    player.primaryMinecraftAccount?.toLowerCase() !== oldUUID.toLowerCase()
  )
    throw new EventRequestError("Invalid linked Minecraft account.");

  return RegistrationIdentity.observe(
    player.discordSnowflake,
    async (accept) => {
      const current = await prismaClient.player.findUnique({
        where: { id: player.id },
      });
      if (!current || !sameIdentity(current, player)) return { count: 0 };
      const name = await MojangAPI.uuidToUsername(newUUID, true);
      if (!name || name !== newUsername)
        throw new EventRequestError(
          "The requested account could not be verified as shown. Reopen /username update."
        );

      return RegistrationIdentity.serializeMutation(() => {
        if (!accept())
          throw new EventRequestError(
            "A newer Minecraft verification was accepted. Review the account again."
          );
        return eventTransaction(prismaClient, async (tx) => {
          const stored = await tx.player.findUnique({
            where: { id: player.id },
          });
          if (!stored || !sameIdentity(stored, player)) return { count: 0 };
          if (oldUUID.toLowerCase() === newUUID.toLowerCase()) {
            await persistVerifiedIdentity(tx, stored, name);
            return { count: 1 };
          }

          await assertUUIDOwner(tx, oldUUID, player.id);
          await assertUUIDOwner(tx, newUUID, player.id);
          // Withdrawn members can still appear in frozen eligibility, late-add,
          // swap or participation evidence. Include their active events in the
          // safety gate, but never mutate the withdrawn applications.
          const affected = await activeIdentitySignups(
            tx,
            player.discordSnowflake,
            true
          );
          const signups = affected.filter(
            ({ row }) => row.status !== "WITHDRAWN"
          );
          if (
            signups.some(
              ({ row }) =>
                row.minecraftUUID.toLowerCase() !== oldUUID.toLowerCase()
            )
          )
            throw new EventRequestError(
              "An active application has a conflicting account. Review it before correcting this player."
            );

          const events = [
            ...new Map(affected.map(({ event }) => [event.id, event])).values(),
          ].sort((a, b) => a.id.localeCompare(b.id));
          for (const event of events) {
            const locked = await lockEvent(tx, event.guildId, event.id);
            if (!["OPEN", "CLOSED"].includes(locked.state))
              throw new EventRequestError(
                "The event changed. Review the account again."
              );
          }

          // Conservative event-wide gate: never invalidate frozen availability or
          // participation by switching a live event member's account.
          if (
            events.length &&
            (await tx.eventGame.count({
              where: {
                eventId: { in: events.map((event) => event.id) },
                OR: [
                  { status: "IN_PROGRESS" },
                  {
                    status: "SCHEDULED",
                    availabilityStatus: { in: ["CLOSING", "CLOSED"] },
                  },
                  { deliveries: { some: { status: "SENDING" } } },
                ],
              },
            }))
          )
            throw new EventRequestError(
              "An affected event has a locked or ongoing game. Finish or resolve that game before correcting the account."
            );

          if (
            !Array.isArray(stored.minecraftAccounts) ||
            stored.minecraftAccounts.some((entry) => typeof entry !== "string")
          )
            throw new EventRequestError(
              "Malformed account history; organiser review required."
            );
          const accounts = [
            ...new Set([
              ...stored.minecraftAccounts,
              ...(stored.latestIGN ? [stored.latestIGN] : []),
              oldUUID.toLowerCase(),
              name,
            ]),
          ];
          const result = await tx.player.updateMany({
            where: {
              id: player.id,
              discordSnowflake: player.discordSnowflake,
              primaryMinecraftAccount: stored.primaryMinecraftAccount,
              AND: [
                stored.latestIGN == null
                  ? {
                      OR: [
                        { latestIGN: null },
                        { latestIGN: { isSet: false } },
                      ],
                    }
                  : { latestIGN: stored.latestIGN },
                { minecraftAccounts: { equals: stored.minecraftAccounts } },
              ],
            },
            data: {
              primaryMinecraftAccount: newUUID.toLowerCase(),
              latestIGN: name,
              minecraftAccounts: accounts,
            },
          });
          if (result.count !== 1)
            throw new EventRequestError(
              "The stored account changed. Review the correction again."
            );
          for (const { row } of signups) {
            const updated = await tx.eventSignup.updateMany({
              where: {
                id: row.id,
                status: row.status,
                minecraftUUID: row.minecraftUUID,
                minecraftUsername: row.minecraftUsername,
                updatedAt: row.updatedAt,
              },
              data: {
                minecraftUUID: newUUID.toLowerCase(),
                minecraftUsername: name,
                updatedAt: row.updatedAt,
              },
            });
            if (updated.count !== 1)
              throw new EventRequestError(
                "An event application changed. Review the correction again."
              );
          }
          return result;
        });
      });
    }
  );
}
