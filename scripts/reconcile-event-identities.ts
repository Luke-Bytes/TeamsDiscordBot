import "dotenv/config";
import { MinecraftMaintenanceCooldown } from "../src/api/MojangAPI";
import { createPrismaClient } from "../src/database/prismaClient";
import {
  applyEventIdentityRepair,
  IdentityRepairError,
  parseIdentityRepairArgs,
  planEventIdentityRepair,
} from "../src/logic/EventIdentityRepair";
import { identityDatabaseFingerprint } from "../src/logic/IdentityMaintenanceOptions";

const prismaClient = createPrismaClient([]);

async function main() {
  const args = process.argv.slice(2);
  const database = identityDatabaseFingerprint(process.env.DATABASE_URL ?? "");
  if (args.length === 1 && args[0] === "--identify-database") {
    console.log(JSON.stringify({ database }));
    return;
  }
  const options = parseIdentityRepairArgs(args);
  if (options.target.database !== database)
    throw new IdentityRepairError(
      "Database fingerprint does not match the configured target."
    );
  if (options.apply) {
    const result = await applyEventIdentityRepair(
      options.target,
      options.plan!,
      (entry) => console.log(JSON.stringify(entry)),
      prismaClient
    );
    console.log(JSON.stringify(result, null, 2));
    if (
      result.failed ||
      !result.protectedUnchanged ||
      !result.permittedChangesMatch ||
      result.unresolved.length
    )
      process.exitCode = 2;
    return;
  }
  const plan = await planEventIdentityRepair(options.target, prismaClient);
  console.log(JSON.stringify(plan, null, 2));
  const unresolved = plan.entries.filter(
    (e) => e.classification !== "repair" && e.classification !== "unchanged"
  );
  if (
    unresolved.length ||
    (options.verify && plan.entries.some((e) => e.classification === "repair"))
  )
    process.exitCode = 2;
}

main()
  .finally(() => prismaClient.$disconnect())
  .catch((error: unknown) => {
    // Never print connection strings or arbitrary Prisma/provider errors.
    console.error(
      error instanceof IdentityRepairError ||
        error instanceof MinecraftMaintenanceCooldown
        ? error.message
        : "Identity repair aborted or could not be confirmed. Obtain a new preview before retrying."
    );
    process.exitCode = 1;
  });
