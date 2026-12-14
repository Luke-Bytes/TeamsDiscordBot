import { createHash } from "crypto";
import { MojangAPI } from "../api/MojangAPI";
import { RegistrationIdentity } from "../database/RegistrationIdentity";
import { prismaClient } from "../database/prismaClient";
import {
  activeIdentitySignups,
  assertUUIDOwner,
  persistVerifiedIdentity,
  sameIdentity,
  type LinkedIdentity,
} from "./EventIdentityRefresh";
import {
  maintenanceIssue,
  maintenanceLookup,
  pacedMaintenanceLookup,
} from "./IdentityMaintenanceEvidence";
import {
  eventTransaction,
  type EventDatabase,
  type EventTransaction,
} from "./EventTransaction";

export type RepairTarget = {
  guildId: string;
  eventId: string;
  database: string;
};
export class IdentityRepairError extends Error {}

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

type SignupEvidence = Awaited<ReturnType<typeof activeIdentitySignups>>;

function signupEvidence(signups: SignupEvidence) {
  return signups.map(({ row, event }) => ({
    eventId: event.id,
    guildId: event.guildId,
    eventRevision: event.revision,
    signupId: row.id,
    status: row.status,
    uuid: row.minecraftUUID,
    name: row.minecraftUsername,
    updatedAt: row.updatedAt,
  }));
}

async function assertSafeEvent(
  db: Pick<EventTransaction, "standaloneEvent" | "eventGame">,
  guildId: string,
  eventId: string
) {
  const event = await db.standaloneEvent.findFirst({
    where: { id: eventId, guildId },
  });
  if (!event || !["OPEN", "CLOSED"].includes(event.state))
    throw new IdentityRepairError("Target event is absent or not active.");
  const recovering = await db.eventGame.count({
    where: {
      eventId,
      OR: [
        { availabilityStatus: "CLOSING" },
        { deliveries: { some: { status: "SENDING" } } },
      ],
    },
  });
  if (recovering)
    throw new IdentityRepairError("Resolve event-game recovery before repair.");
  return event;
}

/** Hash protected records without including private answers in the preview. */
async function protectedEvidence(
  db: EventDatabase,
  eventIds: string[],
  permittedSignupIds: string[],
  playerIds: string[],
  permittedPlayerIds: string[]
) {
  const where = { eventId: { in: eventIds } };
  const [events, signups, memberships, teams, drafts, games] =
    await Promise.all([
      db.standaloneEvent.findMany({
        where: { id: { in: eventIds } },
        orderBy: { id: "asc" },
      }),
      db.eventSignup.findMany({ where, orderBy: { id: "asc" } }),
      db.eventTeamMembership.findMany({ where, orderBy: { id: "asc" } }),
      db.eventTeam.findMany({ where, orderBy: { id: "asc" } }),
      db.eventDraft.findMany({ where, orderBy: { id: "asc" } }),
      db.eventGame.findMany({ where, orderBy: { id: "asc" } }),
    ]);
  const guildState = await db.eventGuildState.findMany({
    where: {
      guildId: { in: [...new Set(events.map((event) => event.guildId))] },
    },
    orderBy: { guildId: "asc" },
  });
  const permitted = new Set(permittedSignupIds);
  const permittedPlayers = new Set(permittedPlayerIds);
  const players = await db.player.findMany({
    where: { id: { in: playerIds } },
    orderBy: { id: "asc" },
  });
  return fingerprint([
    players.map((player) =>
      permittedPlayers.has(player.id)
        ? {
            ...player,
            latestIGN: undefined,
            minecraftAccounts: undefined,
            updatedAt: undefined,
          }
        : player
    ),
    events,
    guildState,
    signups.map((row) =>
      permitted.has(row.id) ? { ...row, minecraftUsername: undefined } : row
    ),
    memberships,
    teams,
    drafts,
    games,
  ]);
}

type RepairEntry = {
  discordUserId: string;
  player?: LinkedIdentity;
  signups: ReturnType<typeof signupEvidence>;
  classification:
    | "unchanged"
    | "repair"
    | "missing-player"
    | "invalid-uuid"
    | "ownership-conflict"
    | "event-uuid-conflict"
    | "provider-unavailable"
    | "ambiguous-verified-name"
    | "invalid-history";
  verifiedName?: string;
};

export async function planEventIdentityRepair(
  target: RepairTarget,
  db: EventDatabase = prismaClient,
  lookup?: (uuid: string) => Promise<string | null>
) {
  const originalEvent = await assertSafeEvent(
    db,
    target.guildId,
    target.eventId
  );
  const applications = await db.eventSignup.findMany({
    where: { eventId: target.eventId },
    orderBy: { id: "asc" },
  });
  // Load only target applicants. The shared raw query checks global UUID
  // ownership, including mixed-case historical claims outside this event.
  const players = await db.player.findMany({
    where: {
      discordSnowflake: {
        in: applications
          .filter((row) => ["CONFIRMED", "RESERVE"].includes(row.status))
          .map((row) => row.discordUserId),
      },
    },
    select: {
      id: true,
      discordSnowflake: true,
      primaryMinecraftAccount: true,
      latestIGN: true,
      minecraftAccounts: true,
    },
    orderBy: { id: "asc" },
  });
  const byDiscord = new Map(players.map((p) => [p.discordSnowflake, p]));
  const entries: RepairEntry[] = [];
  const affected = new Map([[target.eventId, target.guildId]]);
  for (const row of applications) {
    if (!["CONFIRMED", "RESERVE"].includes(row.status)) continue;
    const player = byDiscord.get(row.discordUserId);
    const signups = await activeIdentitySignups(db, row.discordUserId);
    for (const { event } of signups) affected.set(event.id, event.guildId);
    const entry: RepairEntry = {
      discordUserId: row.discordUserId,
      player,
      signups: signupEvidence(signups),
      classification: "missing-player",
    };
    entries.push(entry);
    if (!player) continue;
    if (
      !Array.isArray(player.minecraftAccounts) ||
      player.minecraftAccounts.some((value) => typeof value !== "string")
    ) {
      entry.classification = "invalid-history";
      continue;
    }
    const uuid = player.primaryMinecraftAccount;
    if (!MojangAPI.validUUID(uuid)) {
      entry.classification = "invalid-uuid";
      continue;
    }
    try {
      await assertUUIDOwner(db, uuid, player.id);
    } catch (error) {
      if (maintenanceIssue(error) !== "ownership-conflict") throw error;
      entry.classification = "ownership-conflict";
      continue;
    }
    if (
      signups.some(
        ({ row: signup }) =>
          !MojangAPI.validUUID(signup.minecraftUUID) ||
          signup.minecraftUUID.toLowerCase() !== uuid.toLowerCase()
      )
    ) {
      entry.classification = "event-uuid-conflict";
      continue;
    }
    const verifiedName = await repairLookup(uuid, lookup);
    if (!verifiedName || !MojangAPI.validateUsername(verifiedName)) {
      entry.classification = "provider-unavailable";
      continue;
    }
    entry.verifiedName = verifiedName;
    entry.classification =
      player.latestIGN !== verifiedName ||
      !player.minecraftAccounts.includes(verifiedName) ||
      signups.some(
        ({ row: signup }) => signup.minecraftUsername !== verifiedName
      )
        ? "repair"
        : "unchanged";
  }
  for (const [eventId, guildId] of affected)
    await assertSafeEvent(db, guildId, eventId);
  const eventIds = [...affected.keys()].sort();
  const verifiedNames = new Map<string, RepairEntry[]>();
  for (const entry of entries) {
    if (!entry.verifiedName) continue;
    const key = entry.verifiedName.toLowerCase();
    verifiedNames.set(key, [...(verifiedNames.get(key) ?? []), entry]);
  }
  for (const matches of verifiedNames.values())
    if (matches.length > 1)
      for (const entry of matches)
        entry.classification = "ambiguous-verified-name";
  const permittedSignupIds = entries
    .filter((entry) => entry.classification === "repair")
    .flatMap((entry) =>
      entry.signups
        .filter((signup) => signup.name !== entry.verifiedName)
        .map((signup) => signup.signupId)
    )
    .sort();
  const playerIds = entries
    .flatMap((entry) => (entry.player ? [entry.player.id] : []))
    .sort();
  const permittedPlayerIds = entries
    .filter(
      (entry) =>
        entry.classification === "repair" &&
        entry.player &&
        (entry.player.latestIGN !== entry.verifiedName ||
          !entry.player.minecraftAccounts.includes(entry.verifiedName!))
    )
    .map((entry) => entry.player!.id)
    .sort();
  const protectedHash = await protectedEvidence(
    db,
    eventIds,
    permittedSignupIds,
    playerIds,
    permittedPlayerIds
  );
  const nameClaims = new Map<string, string[]>();
  const currentNames = [
    ...new Set(
      entries.flatMap((entry) =>
        entry.player?.latestIGN ? [entry.player.latestIGN.toLowerCase()] : []
      )
    ),
  ];
  // Stored names are diagnostics, not proof of ownership or fresh evidence.
  const namePlayers = currentNames.length
    ? await db.player.findMany({
        where: { latestIGN: { in: currentNames, mode: "insensitive" } },
        select: { id: true, latestIGN: true },
        orderBy: { id: "asc" },
      })
    : [];
  for (const player of namePlayers) {
    if (!player.latestIGN) continue;
    const key = player.latestIGN.toLowerCase();
    nameClaims.set(key, [...(nameClaims.get(key) ?? []), player.id]);
  }
  const latestEvent = await assertSafeEvent(db, target.guildId, target.eventId);
  const latestApplications = await db.eventSignup.findMany({
    where: { eventId: target.eventId },
    orderBy: { id: "asc" },
  });
  if (
    fingerprint([originalEvent, applications]) !==
    fingerprint([latestEvent, latestApplications])
  )
    throw new IdentityRepairError(
      "Target changed while planning. Obtain a new preview."
    );
  const plan = {
    target,
    applicationsInspected: applications.length,
    playersInspected: entries.length,
    plannedPlayerWrites: permittedPlayerIds.length,
    plannedSignupWrites: permittedSignupIds.length,
    classificationCounts: Object.fromEntries(
      [...new Set(entries.map((entry) => entry.classification))]
        .sort()
        .map((classification) => [
          classification,
          entries.filter((entry) => entry.classification === classification)
            .length,
        ])
    ),
    historicalExcluded: applications.length - entries.length,
    affectedEvents: eventIds,
    protectedHash,
    permittedSignupIds,
    playerIds,
    permittedPlayerIds,
    duplicateCurrentNames: [...nameClaims.entries()]
      .filter(
        ([, ids]) =>
          ids.length > 1 &&
          entries.some((e) => e.player && ids.includes(e.player.id))
      )
      .map(([name, ids]) => ({ name, ids })),
    entries,
  };
  return { ...plan, fingerprint: fingerprint(plan) };
}

function repairLookup(
  uuid: string,
  lookup?: (uuid: string) => Promise<string | null>
) {
  return pacedMaintenanceLookup(
    uuid,
    lookup ?? maintenanceLookup,
    lookup ? async () => undefined : undefined
  );
}

/** Verify the masked identity fields independently, including exact history
 * append and all compatibility names. An unconfirmed transaction may have
 * committed or rolled back, but must not have applied a partial identity.
 */
function matchesRepairEvidence(
  before: RepairEntry,
  after: RepairEntry | undefined,
  applied: boolean
) {
  if (!after || !!before.player !== !!after.player) return false;
  const name = applied ? before.verifiedName : undefined;
  if (before.player && after.player) {
    const expected = name
      ? {
          ...before.player,
          latestIGN: name,
          minecraftAccounts: before.player.minecraftAccounts.includes(name)
            ? before.player.minecraftAccounts
            : [...before.player.minecraftAccounts, name],
        }
      : before.player;
    if (!sameIdentity(expected, after.player)) return false;
  }
  const signups = name
    ? before.signups.map((signup) => ({ ...signup, name }))
    : before.signups;
  return fingerprint(signups) === fingerprint(after.signups);
}

export async function applyEventIdentityRepair(
  target: RepairTarget,
  reviewedFingerprint: string,
  report: (result: { discordUserId: string; outcome: string }) => void,
  db: EventDatabase = prismaClient,
  lookup?: (uuid: string) => Promise<string | null>
) {
  const plan = await planEventIdentityRepair(target, db, lookup);
  if (plan.fingerprint !== reviewedFingerprint)
    throw new IdentityRepairError(
      "Reviewed plan is stale. Obtain and review a new preview."
    );
  let failed = 0;
  const committed = new Set<string>();
  const unconfirmed = new Set<string>();
  for (const entry of plan.entries) {
    if (
      entry.classification !== "repair" ||
      !entry.player ||
      !entry.verifiedName
    )
      continue;
    const player = entry.player;
    const name = entry.verifiedName;
    const fresh = await repairLookup(player.primaryMinecraftAccount!, lookup);
    if (fresh !== name) {
      failed++;
      report({
        discordUserId: entry.discordUserId,
        outcome: fresh ? "stale-evidence" : "provider-unavailable",
      });
      break;
    }
    try {
      await RegistrationIdentity.serializeMutation(() =>
        eventTransaction(db, async (tx) => {
          await assertSafeEvent(tx, target.guildId, target.eventId);
          const signups = await activeIdentitySignups(tx, entry.discordUserId);
          if (
            fingerprint(signupEvidence(signups)) !== fingerprint(entry.signups)
          )
            throw new IdentityRepairError("Application evidence changed.");
          for (const { event } of signups)
            await assertSafeEvent(tx, event.guildId, event.id);
          await persistVerifiedIdentity(tx, player, name, true);
        })
      );
      committed.add(entry.discordUserId);
    } catch (error) {
      failed++;
      const known = maintenanceIssue(error);
      const outcome =
        known ??
        (error instanceof IdentityRepairError ? "blocked" : "unconfirmed");
      if (outcome === "unconfirmed") unconfirmed.add(entry.discordUserId);
      report({ discordUserId: entry.discordUserId, outcome });
      // Do not continue a reviewed plan after an unknown outcome.
      break;
    }
    report({ discordUserId: entry.discordUserId, outcome: "committed" });
  }
  const protectedUnchanged =
    (await protectedEvidence(
      db,
      plan.affectedEvents,
      plan.permittedSignupIds,
      plan.playerIds,
      plan.permittedPlayerIds
    )) === plan.protectedHash;
  const verification = await planEventIdentityRepair(target, db, lookup);
  const verifiedEntries = new Map(
    verification.entries.map((entry) => [entry.discordUserId, entry])
  );
  const permittedChangesMatch = plan.entries.every((entry) => {
    const after = verifiedEntries.get(entry.discordUserId);
    const id = entry.discordUserId;
    return (
      matchesRepairEvidence(entry, after, committed.has(id)) ||
      (unconfirmed.has(id) && matchesRepairEvidence(entry, after, true))
    );
  });
  return {
    failed,
    committed: committed.size,
    unconfirmed: unconfirmed.size,
    blocked: failed - unconfirmed.size,
    notAttempted:
      plan.entries.filter((entry) => entry.classification === "repair").length -
      committed.size -
      failed,
    protectedUnchanged,
    permittedChangesMatch,
    unresolved: verification.entries.filter(
      (e) => e.classification !== "unchanged"
    ),
    verificationFingerprint: verification.fingerprint,
  };
}

export function parseIdentityRepairArgs(args: string[]) {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (["--apply", "--maintenance-confirmed", "--verify"].includes(arg)) {
      if (flags.has(arg)) throw new IdentityRepairError("Duplicate option.");
      flags.add(arg);
    } else if (["--guild", "--event", "--plan", "--database"].includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith("--") || values.has(arg))
        throw new IdentityRepairError("Missing or duplicate option value.");
      values.set(arg, value);
    } else throw new IdentityRepairError("Unknown option.");
  }
  const guildId = values.get("--guild");
  const eventId = values.get("--event");
  const apply = flags.has("--apply");
  const verify = flags.has("--verify");
  const plan = values.get("--plan");
  const database = values.get("--database");
  if (!guildId || !eventId || !database || !/^[a-f0-9]{64}$/.test(database))
    throw new IdentityRepairError(
      "Explicit guild, event and database fingerprint required."
    );
  if (
    apply &&
    (verify ||
      !flags.has("--maintenance-confirmed") ||
      !plan ||
      !/^[a-f0-9]{64}$/.test(plan))
  )
    throw new IdentityRepairError(
      "Apply requires the reviewed plan and maintenance confirmation."
    );
  if (!apply && (plan || flags.has("--maintenance-confirmed")))
    throw new IdentityRepairError(
      "Apply-only options supplied without --apply."
    );
  return { target: { guildId, eventId, database }, apply, verify, plan };
}
