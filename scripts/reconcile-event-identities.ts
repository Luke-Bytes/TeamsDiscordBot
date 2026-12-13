import "dotenv/config";
import { prismaClient } from "../src/database/prismaClient";
import {
  applyEventIdentityRepair,
  fingerprint,
  IdentityRepairError,
  parseIdentityRepairArgs,
  planEventIdentityRepair,
} from "../src/logic/EventIdentityRepair";

async function main() {
  const args = process.argv.slice(2);
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (
    !["mongodb:", "mongodb+srv:"].includes(url.protocol) ||
    url.pathname.length < 2
  )
    throw new IdentityRepairError("An explicit MongoDB database is required.");
  // Exclude credentials and query parameters from the identifier.
  const database = fingerprint([url.protocol, url.host, url.pathname]);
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
      (entry) => console.log(JSON.stringify(entry))
    );
    console.log(JSON.stringify(result, null, 2));
    if (result.failed || !result.protectedUnchanged || result.unresolved.length)
      process.exitCode = 2;
    return;
  }
  const plan = await planEventIdentityRepair(options.target);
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
  .catch((error: unknown) => {
    // Never print connection strings or arbitrary Prisma/provider errors.
    console.error(
      error instanceof IdentityRepairError
        ? error.message
        : "Identity repair aborted or could not be confirmed. Obtain a new preview before retrying."
    );
    process.exitCode = 1;
  })
  .finally(() => prismaClient.$disconnect());
