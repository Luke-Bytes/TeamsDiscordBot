import type { Player } from "@prisma/client";
import { MojangAPI } from "../api/MojangAPI";
import { RegistrationIdentity } from "../database/RegistrationIdentity";
import { prismaClient } from "../database/prismaClient";
import {
  eventTransaction,
  lockEvent,
  type EventTransaction,
  type EventDatabase,
} from "./EventTransaction";

export type LinkedIdentity = Pick<
  Player,
  | "id"
  | "discordSnowflake"
  | "primaryMinecraftAccount"
  | "latestIGN"
  | "minecraftAccounts"
>;

export function sameIdentity(a: LinkedIdentity, b: LinkedIdentity) {
  return (
    a.id === b.id &&
    a.discordSnowflake === b.discordSnowflake &&
    a.primaryMinecraftAccount === b.primaryMinecraftAccount &&
    a.latestIGN === b.latestIGN &&
    JSON.stringify(a.minecraftAccounts) === JSON.stringify(b.minecraftAccounts)
  );
}

/** UUID ownership includes mixed-case legacy array entries, never name aliases. */
export async function assertUUIDOwner(
  tx: Pick<EventTransaction, "player">,
  uuid: string,
  playerId: string
) {
  if (!MojangAPI.validUUID(uuid)) throw new Error("Invalid linked UUID.");
  const match = { $regex: "^" + uuid + "$", $options: "i" };
  const owners = await tx.player.findRaw({
    filter: {
      _id: { $ne: playerId },
      $or: [{ primaryMinecraftAccount: match }, { minecraftAccounts: match }],
    },
    options: { projection: { _id: 1 }, limit: 1 },
  });
  if (!Array.isArray(owners) || owners.length)
    throw new Error(RegistrationIdentity.ownershipConflict);
}

export async function activeIdentitySignups(
  tx: Pick<EventTransaction, "standaloneEvent" | "eventSignup">,
  discordUserId: string
) {
  const rows = await tx.eventSignup.findMany({
    where: {
      discordUserId,
      status: { in: ["CONFIRMED", "RESERVE"] },
    },
    orderBy: { id: "asc" },
  });
  const events = await tx.standaloneEvent.findMany({
    where: {
      id: { in: rows.map((row) => row.eventId) },
      state: { in: ["OPEN", "CLOSED"] },
    },
    select: { id: true, guildId: true, revision: true },
  });
  const active = new Map(events.map((event) => [event.id, event]));
  return rows.flatMap((row) => {
    const event = active.get(row.eventId);
    return event ? [{ row, event }] : [];
  });
}

/** Read-only checks shared by preview and conditional persistence. */
export async function inspectVerifiedIdentity(
  tx: Pick<EventTransaction, "player" | "standaloneEvent" | "eventSignup">,
  expected: LinkedIdentity,
  name: string
) {
  const uuid = expected.primaryMinecraftAccount;
  if (!MojangAPI.validUUID(uuid) || !MojangAPI.validateUsername(name))
    throw new Error("Invalid identity evidence.");
  const current = await tx.player.findUnique({ where: { id: expected.id } });
  if (!current || !sameIdentity(current, expected))
    throw new Error("Stored identity changed; obtain fresh verification.");
  await assertUUIDOwner(tx, uuid, expected.id);
  const signups = await activeIdentitySignups(tx, expected.discordSnowflake);
  if (
    signups.some(
      ({ row }) =>
        !MojangAPI.validUUID(row.minecraftUUID) ||
        row.minecraftUUID.toLowerCase() !== uuid.toLowerCase()
    )
  )
    throw new Error(
      "Conflicting active event account; organiser review required."
    );

  const changed = signups.filter(({ row }) => row.minecraftUsername !== name);
  if (
    !Array.isArray(current.minecraftAccounts) ||
    current.minecraftAccounts.some((entry) => typeof entry !== "string")
  )
    throw new Error("Malformed account history; organiser review required.");
  const accounts = current.minecraftAccounts.includes(name)
    ? current.minecraftAccounts
    : [...current.minecraftAccounts, name];
  const playerChanged =
    current.latestIGN !== name || accounts !== current.minecraftAccounts;
  return { current, signups, changed, accounts, playerChanged, uuid };
}

/** Do not change active identity compatibility fields during recovery. */
export async function assertIdentityMaintenanceReady(
  db: Pick<EventTransaction, "eventGame">,
  eventIds: string[]
) {
  if (!eventIds.length) return;
  if (
    await db.eventGame.count({
      where: {
        eventId: { in: eventIds },
        OR: [
          { availabilityStatus: "CLOSING" },
          { deliveries: { some: { status: "SENDING" } } },
        ],
      },
    })
  )
    throw new Error(
      "Resolve event-game recovery before refreshing identities."
    );
}

/**
 * Persist a freshly verified same-account name. Caller owns the identity queue
 * and transaction. No provider calls, account switching, or historical writes.
 * Maintenance mode requires externally enforced exclusive writer access.
 */
export async function persistVerifiedIdentity(
  tx: EventTransaction,
  expected: LinkedIdentity,
  name: string,
  maintenance = false
) {
  const { current, signups, changed, accounts, playerChanged, uuid } =
    await inspectVerifiedIdentity(tx, expected, name);
  if (maintenance && (playerChanged || changed.length))
    await assertIdentityMaintenanceReady(
      tx,
      signups.map(({ event }) => event.id)
    );
  if (!maintenance) {
    // Serialise against event finish/withdrawal, in deterministic event order.
    for (const event of changed
      .map((entry) => entry.event)
      .sort((a, b) => a.id.localeCompare(b.id))) {
      const locked = await lockEvent(tx, event.guildId, event.id);
      if (!["OPEN", "CLOSED"].includes(locked.state))
        throw new Error("Event is no longer active.");
    }
  }
  if (playerChanged) {
    const result = await tx.player.updateMany({
      where: {
        id: current.id,
        discordSnowflake: current.discordSnowflake,
        primaryMinecraftAccount: uuid,
        AND: [
          current.latestIGN == null
            ? { OR: [{ latestIGN: null }, { latestIGN: { isSet: false } }] }
            : { latestIGN: current.latestIGN },
          { minecraftAccounts: { equals: current.minecraftAccounts } },
        ],
      },
      data: { latestIGN: name, minecraftAccounts: accounts },
    });
    if (result.count !== 1) throw new Error("Stored identity changed.");
  }
  for (const { row } of changed) {
    const result = await tx.eventSignup.updateMany({
      where: {
        id: row.id,
        status: row.status,
        minecraftUUID: row.minecraftUUID,
        minecraftUsername: row.minecraftUsername,
        updatedAt: row.updatedAt,
      },
      // Keep optimistic application-edit tokens and registration history intact.
      data: { minecraftUsername: name, updatedAt: row.updatedAt },
    });
    if (result.count !== 1) throw new Error("Event application changed.");
  }
  return { playerChanged, signupsChanged: changed.length };
}

export type RefreshOutcome =
  | "verified"
  | "unavailable"
  | "missing"
  | "conflict"
  | "busy";

const pending = new Map<string, Promise<RefreshOutcome>>();
const recent = new Map<string, number>();
const maxConcurrent = 4;
const maxRecent = 500;

/** Bounded best-effort refresh for reaction ingestion; never links an account. */
export function refreshLinkedIdentity(
  discordUserId: string,
  db: EventDatabase = prismaClient,
  eligible?: (tx: EventTransaction) => Promise<boolean>
): Promise<RefreshOutcome> {
  const existing = pending.get(discordUserId);
  if (existing) return existing;
  if ((recent.get(discordUserId) ?? 0) > Date.now())
    return Promise.resolve("busy");
  if (pending.size >= maxConcurrent) return Promise.resolve("busy");
  const work = (async (): Promise<RefreshOutcome> => {
    const player = await db.player.findUnique({
      where: { discordSnowflake: discordUserId },
    });
    if (!player || !MojangAPI.validUUID(player.primaryMinecraftAccount))
      return "missing";
    const name = await MojangAPI.uuidToUsername(
      player.primaryMinecraftAccount,
      true
    );
    if (!name) return "unavailable";
    await RegistrationIdentity.serializeMutation(() =>
      eventTransaction(db, async (tx) => {
        if (eligible && !(await eligible(tx)))
          throw new Error("Registration changed.");
        return persistVerifiedIdentity(tx, player, name);
      })
    );
    return "verified";
  })()
    .catch((): RefreshOutcome => "conflict")
    .finally(() => {
      pending.delete(discordUserId);
    });
  pending.set(discordUserId, work);
  recent.delete(discordUserId);
  if (recent.size >= maxRecent) {
    const oldest = recent.keys().next().value;
    if (oldest !== undefined) recent.delete(oldest);
  }
  recent.set(discordUserId, Date.now() + 60_000);
  return work;
}
