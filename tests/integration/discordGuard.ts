// First import of the live Discord worker; never import production services
// with a shared database URL.
import { isExactTarget } from "./mongoTarget";

const name = process.env.TEAMS_IT_NAMESPACE;
if (
  process.env.TEAMS_IT_DISCORD !== "1" ||
  !name ||
  !isExactTarget(process.env.DATABASE_URL ?? "", name)
)
  throw new Error("Discord worker requires an isolated test database");
