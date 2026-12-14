import { createHash } from "node:crypto";
import { MojangAPI } from "../api/MojangAPI";
import { RegistrationIdentity } from "../database/RegistrationIdentity";
import {
  assertIdentityMaintenanceReady,
  inspectVerifiedIdentity,
  persistVerifiedIdentity,
  type LinkedIdentity,
} from "./EventIdentityRefresh";
import { eventTransaction, type EventDatabase } from "./EventTransaction";

export function bulkIGNRefreshOptions(args: string[], databaseUrl: string) {
  const url = new URL(databaseUrl);
  if (
    !["mongodb:", "mongodb+srv:"].includes(url.protocol) ||
    url.pathname.length < 2
  )
    throw new Error("Explicit MongoDB database required.");
  const database = createHash("sha256")
    .update(JSON.stringify([url.protocol, url.host, url.pathname]))
    .digest("hex");
  if (args.length === 1 && args[0] === "--identify-database")
    return { database, identify: true, apply: false };
  if (!args.length) return { database, identify: false, apply: false };
  if (
    args.length !== 4 ||
    args[0] !== "--apply" ||
    args[1] !== "--maintenance-confirmed" ||
    args[2] !== "--database" ||
    args[3] !== database
  )
    throw new Error(
      "Apply requires the exact configured database fingerprint and maintenance confirmation."
    );
  return { database, identify: false, apply: true };
}

type Outcome =
  | "unlinked"
  | "invalid-identity"
  | "provider-unavailable"
  | "unchanged"
  | "proposed"
  | "updated"
  | "review-required"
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

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 500));

/** Global routine refresh, not an account recovery or transfer tool.
 * Apply requires external writer exclusion; each fresh observation is persisted
 * independently. Preview uses the same validation without a transaction/write.
 */
export async function bulkRefreshIGNs(
  db: EventDatabase,
  apply: boolean,
  report: (result: Result) => void,
  lookup = (uuid: string) => MojangAPI.uuidToUsername(uuid, true),
  pace = pause
) {
  const counts: Record<Outcome, number> = {
    unlinked: 0,
    "invalid-identity": 0,
    "provider-unavailable": 0,
    unchanged: 0,
    proposed: 0,
    updated: 0,
    "review-required": 0,
    unconfirmed: 0,
  };
  let checked = 0;
  let playerWrites = 0;
  let signupWrites = 0;
  let afterId: string | undefined;

  async function refresh(player: LinkedIdentity): Promise<Result> {
    const base = { playerId: player.id };
    const uuid = player.primaryMinecraftAccount;
    if (
      !Array.isArray(player.minecraftAccounts) ||
      player.minecraftAccounts.some((entry) => typeof entry !== "string")
    )
      return { ...base, outcome: "invalid-identity" };
    if (!uuid && !player.latestIGN && !player.minecraftAccounts.length)
      return { ...base, outcome: "unlinked" };
    if (!MojangAPI.validUUID(uuid))
      return { ...base, outcome: "invalid-identity" };

    let name: string | null;
    try {
      name = await lookup(uuid);
    } catch {
      name = null;
    } finally {
      await pace();
    }
    if (!name || !MojangAPI.validateUsername(name))
      return { ...base, outcome: "provider-unavailable" };
    const evidence = { ...base, before: player.latestIGN, after: name };
    let inspected: Awaited<ReturnType<typeof inspectVerifiedIdentity>>;
    try {
      inspected = await inspectVerifiedIdentity(db, player, name);
      if (!inspected.playerChanged && !inspected.changed.length)
        return { ...base, outcome: "unchanged" };
      await assertIdentityMaintenanceReady(
        db,
        inspected.signups.map(({ event }) => event.id)
      );
    } catch {
      return { ...evidence, outcome: "review-required" };
    }
    const proposed = {
      ...evidence,
      playerChanged: inspected.playerChanged,
      signupsChanged: inspected.changed.length,
      affectedEvents: inspected.changed.map(({ event }) => event.id),
    };
    if (!apply) return { ...proposed, outcome: "proposed" };
    try {
      const committed = await RegistrationIdentity.serializeMutation(() =>
        eventTransaction(db, (tx) =>
          persistVerifiedIdentity(tx, player, name, true)
        )
      );
      return {
        ...proposed,
        ...committed,
        outcome:
          committed.playerChanged || committed.signupsChanged
            ? "updated"
            : "unchanged",
      };
    } catch {
      // Never assume that an exception means the write did not commit.
      return { ...proposed, outcome: "unconfirmed" };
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
      const result = await refresh(player);
      checked++;
      counts[result.outcome]++;
      if (result.outcome === (apply ? "updated" : "proposed")) {
        playerWrites += Number(result.playerChanged);
        signupWrites += result.signupsChanged ?? 0;
      }
      if (result.outcome !== "unchanged" && result.outcome !== "unlinked")
        report(result);
    }
    afterId = players[players.length - 1].id;
  }
  const incomplete =
    counts["invalid-identity"] +
    counts["provider-unavailable"] +
    counts["review-required"] +
    counts.unconfirmed;
  return {
    mode: apply ? "apply" : "preview",
    checked,
    counts,
    playerWrites,
    signupWrites,
    incomplete,
  };
}
