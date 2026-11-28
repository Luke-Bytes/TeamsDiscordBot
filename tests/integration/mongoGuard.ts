// This must be the first import of the live worker.
import { isExactTarget } from "./mongoTarget";
const name = process.env.TEAMS_IT_NAMESPACE;
const url = process.env.DATABASE_URL ?? "";
if (!name || !isExactTarget(url, name)) {
  throw new Error("Live worker requires an isolated test database.");
}

let violations = 0;
function blocked(): never {
  violations++;
  throw new Error("Unexpected external network call");
}
globalThis.fetch = async () => blocked();
for (const protocol of ["node:http", "node:https"]) {
  const transport = require(protocol);
  transport.request = blocked;
  transport.get = blocked;
}
// Prisma's native MongoDB engine does not use Node sockets. Block direct
// socket use too, including Discord REST, WebSockets and undici clients.
const net = require("node:net");
net.Socket.prototype.connect = blocked;
net.connect = blocked;
net.createConnection = blocked;
require("node:tls").connect = blocked;

export function networkViolations() {
  return violations;
}
