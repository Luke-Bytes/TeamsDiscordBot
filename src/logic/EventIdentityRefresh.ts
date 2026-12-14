import type { EventSignup, Player } from "@prisma/client";
import { MojangAPI } from "../api/MojangAPI";
import { RegistrationIdentity } from "../database/RegistrationIdentity";
import { prismaClient } from "../database/prismaClient";
import { EventRequestError } from "./EventRequestError";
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
  playerId?: string
) {
  if (!MojangAPI.validUUID(uuid)) throw new Error("Invalid linked UUID.");
  const match = { $regex: "^" + uuid + "$", $options: "i" };
  const owners = await tx.player.findRaw({
    filter: {
      ...(playerId === undefined ? {} : { _id: { $ne: playerId } }),
      $or: [{ primaryMinecraftAccount: match }, { minecraftAccounts: match }],
    },
    options: { projection: { _id: 1 }, limit: 1 },
  });
  if (!Array.isArray(owners) || owners.length)
    throw new EventRequestError(RegistrationIdentity.ownershipConflict);
}

export async function activeIdentitySignups(
  tx: Pick<EventTransaction, "standaloneEvent" | "eventSignup">,
  discordUserId: string,
  includeWithdrawn = false
) {
  const rows = await tx.eventSignup.findMany({
    where: {
      discordUserId,
      status: {
        in: includeWithdrawn
          ? ["CONFIRMED", "RESERVE", "WITHDRAWN"]
          : ["CONFIRMED", "RESERVE"],
      },
    },
    orderBy: { id: "asc" },
  });
  if (!rows.length) return [];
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

/** Batched display-only projection; no provider requests or writes. */
export async function projectActiveSignupIdentities(
  db: Pick<EventTransaction, "player">,
  state: string,
  rows: EventSignup[]
): Promise<EventSignup[]> {
  if (!["OPEN", "CLOSED"].includes(state)) return rows;

  // Active applications display the current linked account, even if another
  // registration workflow changed Player since the event was signed up for.
  // Finished events and withdrawn applications retain their saved history.
  const ids = rows
    .filter((row) => ["CONFIRMED", "RESERVE"].includes(row.status))
    .map((row) => row.discordUserId);
  if (!ids.length) return rows;
  const players = await db.player.findMany({
    where: { discordSnowflake: { in: ids } },
    select: {
      discordSnowflake: true,
      primaryMinecraftAccount: true,
      latestIGN: true,
    },
  });
  const byDiscord = new Map(players.map((p) => [p.discordSnowflake, p]));
  return rows.map((row) => {
    if (!["CONFIRMED", "RESERVE"].includes(row.status)) return row;
    const player = byDiscord.get(row.discordUserId);
    return MojangAPI.validUUID(player?.primaryMinecraftAccount) &&
      MojangAPI.validateUsername(player.latestIGN ?? "")
      ? {
          ...row,
          minecraftUUID: player.primaryMinecraftAccount,
          minecraftUsername: player.latestIGN!,
        }
      : row;
  });
}

/** Fail closed rather than silently replacing incompatible active accounts. */
export async function compatibleActiveIdentitySignups(
  tx: Pick<EventTransaction, "standaloneEvent" | "eventSignup">,
  discordUserId: string,
  uuid: string
) {
  const signups = await activeIdentitySignups(tx, discordUserId);
  if (
    signups.some(
      ({ row }) =>
        !MojangAPI.validUUID(row.minecraftUUID) ||
        row.minecraftUUID.toLowerCase() !== uuid.toLowerCase()
    )
  )
    throw new EventRequestError(
      "Conflicting active event account; organiser review required."
    );
  return signups;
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
  const signups = await compatibleActiveIdentitySignups(
    tx,
    expected.discordSnowflake,
    uuid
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
 * and transaction, and must accept fresh evidence through observe() first.
 * Pass an alreadyLockedEventId only for an event locked by this transaction.
 * No provider calls, account switching, or historical writes. Maintenance
 * mode instead requires externally enforced exclusive writer access.
 */
export async function persistVerifiedIdentity(
  tx: EventTransaction,
  expected: LinkedIdentity,
  name: string,
  maintenance = false,
  alreadyLockedEventId?: string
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
      if (event.id === alreadyLockedEventId) continue;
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
  const work = RegistrationIdentity.observe(
    discordUserId,
    async (accept): Promise<RefreshOutcome> => {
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
      await RegistrationIdentity.serializeMutation(() => {
        if (!accept())
          throw new Error("A newer identity observation was accepted.");
        return eventTransaction(db, async (tx) => {
          if (eligible && !(await eligible(tx)))
            throw new Error("Registration changed.");
          return persistVerifiedIdentity(tx, player, name);
        });
      });
      return "verified";
    }
  )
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
