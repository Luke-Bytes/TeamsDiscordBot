import "dotenv/config";
import { MinecraftMaintenanceCooldown } from "../src/api/MojangAPI";
import { createPrismaClient } from "../src/database/prismaClient";
import {
  bulkIGNRefreshOptions,
  bulkRefreshIGNs,
} from "../src/logic/BulkIGNRefresh";

const prismaClient = createPrismaClient([]);

async function main() {
  const options = bulkIGNRefreshOptions(
    process.argv.slice(2),
    process.env.DATABASE_URL ?? ""
  );
  console.log(
    JSON.stringify({
      database: options.database,
      scope: "all players",
      mode: options.apply ? "apply" : "preview",
    })
  );
  if (options.identify) return;
  const summary = await bulkRefreshIGNs(prismaClient, options.apply, (result) =>
    console.log(JSON.stringify(result))
  );
  console.log(JSON.stringify(summary, null, 2));
  if (summary.incomplete) process.exitCode = 2;
}

main()
  .finally(() => prismaClient.$disconnect())
  .catch((error: unknown) => {
    console.error(
      error instanceof MinecraftMaintenanceCooldown
        ? error.message
        : "IGN refresh aborted or not confirmed. Check the database, arguments and maintenance state. Apply requires --apply --maintenance-confirmed --database <fingerprint>. Re-preview before retrying."
    );
    process.exitCode = 1;
  });
