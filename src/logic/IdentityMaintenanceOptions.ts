import { createHash } from "node:crypto";
import ConnectionString from "mongodb-connection-string-url";

/** Identify the configured route, not the authenticity of the remote cluster. */
export function identityDatabaseFingerprint(databaseUrl: string): string {
  try {
    const url = new ConnectionString(databaseUrl);
    const database = decodeURIComponent(url.pathname.slice(1));
    if (
      !database ||
      [...database].some(
        (char) => char.charCodeAt(0) < 32 || '/\\. "$*<>:|?'.includes(char)
      )
    )
      throw new Error("Invalid database");
    // Route-changing options are relevant; credentials and authentication
    // options must never be included in the report.
    const routing = [...url.searchParams.entries()]
      .filter(([key]) =>
        [
          "replicaset",
          "directconnection",
          "loadbalanced",
          "srvservicename",
        ].includes(key.toLowerCase())
      )
      .map(([key, value]) => [key.toLowerCase(), value])
      .sort((a, b) => a[0].localeCompare(b[0]));
    return createHash("sha256")
      .update(JSON.stringify([url.protocol, url.hosts, database, routing]))
      .digest("hex");
  } catch {
    throw new Error("Explicit valid MongoDB database required.");
  }
}
