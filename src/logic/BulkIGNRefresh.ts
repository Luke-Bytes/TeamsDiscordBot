import { MojangAPI } from "../api/MojangAPI";
import { RegistrationIdentity } from "../database/RegistrationIdentity";
import {
  activeIdentitySignups,
  assertIdentityMaintenanceReady,
  inspectVerifiedIdentity,
  persistVerifiedIdentity,
  type LinkedIdentity,
} from "./EventIdentityRefresh";
import {
  maintenanceIssue,
  maintenanceLookup,
  pacedMaintenanceLookup,
  type MaintenanceIssue,
} from "./IdentityMaintenanceEvidence";
import { identityDatabaseFingerprint } from "./IdentityMaintenanceOptions";
import { eventTransaction, type EventDatabase } from "./EventTransaction";

export function bulkIGNRefreshOptions(args: string[], databaseUrl: string) {
  const database = identityDatabaseFingerprint(databaseUrl);
  if (args.length === 1 && args[0] === "--identify-database")
    return { database, identify: true, apply: false };
  const flags = new Set<string>();
  let target: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--database") {
      if (target !== undefined || args[++i] !== database)
        throw new Error("Incorrect or duplicate database fingerprint.");
      target = args[i];
    } else if (["--apply", "--maintenance-confirmed"].includes(arg)) {
      if (flags.has(arg)) throw new Error("Duplicate option.");
      flags.add(arg);
    } else throw new Error("Unknown option.");
  }
  const apply = flags.has("--apply");
  if (apply !== flags.has("--maintenance-confirmed") || (apply && !target))
    throw new Error(
      "Apply requires the exact configured database fingerprint and maintenance confirmation."
    );
  return { database, identify: false, apply };
}

type Outcome =
  | "unlinked"
  | "incomplete-identity"
  | "invalid-identity"
  | "provider-unavailable"
  | "ambiguous-verified-name"
  | MaintenanceIssue
  | "unchanged"
  | "proposed"
  | "updated"
  | "unconfirmed";

type Result = {
  playerId: string;
  outcome: Outcome;
  before?: string | null;
  after?: string;
  playerChanged?: boolean;
  signupsChanged?: number;
  affectedEvents?: string[];
};

type Observation = {
  result: Result;
  expected?: LinkedIdentity;
};

/** Global routine refresh, not an account recovery or transfer tool.
 * Read all verified names before writing so conflicting observations cannot
 * be resolved in favour of whichever player happened to sort first.
 * Apply requires exclusive writers and re-verifies each proposed change.
 */
export async function bulkRefreshIGNs(
  db: EventDatabase,
  apply: boolean,
  report: (result: Result) => void,
  lookup = maintenanceLookup,
  pace?: (available: boolean) => Promise<void>
) {
  const counts: Record<Outcome, number> = {
    unlinked: 0,
    "incomplete-identity": 0,
    "invalid-identity": 0,
    "provider-unavailable": 0,
    "ambiguous-verified-name": 0,
    "ownership-conflict": 0,
    "event-uuid-conflict": 0,
    "recovery-blocked": 0,
    "stale-evidence": 0,
    "invalid-history": 0,
    unchanged: 0,
    proposed: 0,
    updated: 0,
    unconfirmed: 0,
  };
  let playerWrites = 0;
  let signupWrites = 0;
  let afterId: string | undefined;
  const observations: Observation[] = [];
  const names = new Map<string, Observation[]>();

  async function inspect(player: LinkedIdentity): Promise<Observation> {
    const base = { playerId: player.id };
    const uuid = player.primaryMinecraftAccount;
    if (
      !Array.isArray(player.minecraftAccounts) ||
      player.minecraftAccounts.some((entry) => typeof entry !== "string")
    )
      return { result: { ...base, outcome: "invalid-history" } };
    if (uuid == null) {
      const hasLegacyEvidence =
        player.latestIGN != null ||
        player.minecraftAccounts.length > 0 ||
        (await activeIdentitySignups(db, player.discordSnowflake)).length > 0;
      return {
        result: {
          ...base,
          outcome: hasLegacyEvidence ? "incomplete-identity" : "unlinked",
        },
      };
    }
    if (!MojangAPI.validUUID(uuid))
      return { result: { ...base, outcome: "invalid-identity" } };

    const name = await pacedMaintenanceLookup(uuid, lookup, pace);
    if (!name) return { result: { ...base, outcome: "provider-unavailable" } };
    const evidence = { ...base, before: player.latestIGN, after: name };
    try {
      const inspected = await inspectVerifiedIdentity(db, player, name);
      if (!inspected.playerChanged && !inspected.changed.length)
        return { result: { ...evidence, outcome: "unchanged" } };
      await assertIdentityMaintenanceReady(
        db,
        inspected.signups.map(({ event }) => event.id)
      );
      return {
        expected: player,
        result: {
          ...evidence,
          outcome: "proposed",
          playerChanged: inspected.playerChanged,
          signupsChanged: inspected.changed.length,
          affectedEvents: inspected.changed.map(({ event }) => event.id),
        },
      };
    } catch (error) {
      const issue = maintenanceIssue(error);
      if (!issue) throw error;
      return { result: { ...evidence, outcome: issue } };
    }
  }

  for (;;) {
    const players = await db.player.findMany({
      where: afterId ? { id: { gt: afterId } } : {},
      orderBy: { id: "asc" },
      take: 100,
      select: {
        id: true,
        discordSnowflake: true,
        primaryMinecraftAccount: true,
        latestIGN: true,
        minecraftAccounts: true,
      },
    });
    if (!players.length) break;
    for (const player of players) {
      const observation = await inspect(player);
      observations.push(observation);
      const name = observation.result.after?.toLowerCase();
      if (name) {
        const matches = names.get(name) ?? [];
        matches.push(observation);
        names.set(name, matches);
      }
    }
    afterId = players[players.length - 1].id;
  }

  for (const matches of names.values())
    if (matches.length > 1)
      for (const { result } of matches)
        if (["proposed", "unchanged"].includes(result.outcome))
          result.outcome = "ambiguous-verified-name";

  async function commit({ expected, result }: Observation): Promise<Result> {
    if (!expected || result.outcome !== "proposed" || !result.after)
      return result;
    const name = await pacedMaintenanceLookup(
      expected.primaryMinecraftAccount!,
      lookup,
      pace
    );
    if (!name) return { ...result, outcome: "provider-unavailable" };
    if (name !== result.after) return { ...result, outcome: "stale-evidence" };
    try {
      const committed = await RegistrationIdentity.serializeMutation(() =>
        eventTransaction(db, (tx) =>
          persistVerifiedIdentity(tx, expected, name, true)
        )
      );
      return {
        ...result,
        ...committed,
        outcome:
          committed.playerChanged || committed.signupsChanged
            ? "updated"
            : "unchanged",
      };
    } catch (error) {
      // An unknown transaction outcome cannot safely be assumed rolled back.
      return { ...result, outcome: maintenanceIssue(error) ?? "unconfirmed" };
    }
  }

  for (const observation of observations) {
    const result = apply ? await commit(observation) : observation.result;
    counts[result.outcome]++;
    if (result.outcome === (apply ? "updated" : "proposed")) {
      playerWrites += Number(result.playerChanged);
      signupWrites += result.signupsChanged ?? 0;
    }
    if (result.outcome !== "unchanged" && result.outcome !== "unlinked")
      report(result);
  }
  const checked = observations.length;
  const incomplete =
    checked -
    counts.unlinked -
    counts.unchanged -
    counts.proposed -
    counts.updated;
  return {
    mode: apply ? "apply" : "preview",
    checked,
    counts,
    playerWrites,
    signupWrites,
    incomplete,
  };
}
