import { MinecraftMaintenanceCooldown, MojangAPI } from "../api/MojangAPI";
import { RegistrationIdentity } from "../database/RegistrationIdentity";

export type MaintenanceIssue =
  | "ownership-conflict"
  | "event-uuid-conflict"
  | "recovery-blocked"
  | "stale-evidence"
  | "invalid-history";

/** Only classify known shared-contract failures; never expose arbitrary errors.
 * Unexpected database failures must not be reported as successful verification.
 */
export function maintenanceIssue(error: unknown): MaintenanceIssue | undefined {
  if (!(error instanceof Error)) return undefined;
  switch (error.message) {
    case RegistrationIdentity.ownershipConflict:
      return "ownership-conflict";
    case "Conflicting active event account; organiser review required.":
      return "event-uuid-conflict";
    case "Resolve event-game recovery before refreshing identities.":
      return "recovery-blocked";
    case "Stored identity changed; obtain fresh verification.":
    case "Stored identity changed.":
    case "Event application changed.":
      return "stale-evidence";
    case "Malformed account history; organiser review required.":
      return "invalid-history";
    default:
      return undefined;
  }
}

export type MaintenanceLookup = (uuid: string) => Promise<string | null>;

export const maintenanceLookup: MaintenanceLookup = (uuid) =>
  MojangAPI.uuidToUsername(uuid, true, { maintenance: true });

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Logical lookups are sequential. The shared provider can retry/fallback
 * internally, so pace more conservatively than ordinary reaction refreshes.
 * Null is inconclusive, never proof that an account is invalid or deleted.
 */
export async function pacedMaintenanceLookup(
  uuid: string,
  lookup: MaintenanceLookup,
  pace = async (available: boolean) => wait(available ? 2000 : 10000)
): Promise<string | null> {
  let name: string | null = null;
  try {
    const result = await lookup(uuid);
    if (result && MojangAPI.validateUsername(result)) name = result;
  } catch (error) {
    if (error instanceof MinecraftMaintenanceCooldown) throw error;
    // An unavailable verification must not erase an existing identity.
  }
  await pace(name !== null);
  return name;
}
