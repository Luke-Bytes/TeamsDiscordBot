// Pure helpers shared by the opt-in launcher, worker guard and offline tests.
// mongodb's installed connection-string parser handles multi-host MongoDB URIs.
const { randomUUID } = require("node:crypto");
const ConnectionString = require("mongodb-connection-string-url").default;

// Atlas limits database names more tightly than standalone MongoDB. A compact
// random namespace retains ample random entropy without exceeding that limit.
function createNamespace() {
  return "teams_it_" + randomUUID().replace(/-/g, "").slice(0, 24);
}
function isIsolatedName(name) {
  return typeof name === "string" && /^teams_it_[a-f0-9]{24}$/.test(name);
}
function isExactTarget(url, namespace) {
  if (!isIsolatedName(namespace)) return false;
  try {
    return (
      decodeURIComponent(new ConnectionString(url).pathname.slice(1)) ===
      namespace
    );
  } catch {
    return false;
  }
}
function isolatedUrl(source, namespace, authSource) {
  if (!isIsolatedName(namespace)) throw new Error("Invalid isolated namespace");
  const parsed = new ConnectionString(source);
  if (decodeURIComponent(parsed.pathname.slice(1)) === namespace)
    throw new Error("Namespace collision");
  // Preserve the actual authentication database resolved by the source driver,
  // including SRV TXT configuration. Do not authenticate against the new database.
  if (parsed.username && authSource) {
    for (const key of [...parsed.searchParams.keys()])
      if (key.toLowerCase() === "authsource") parsed.searchParams.delete(key);
    parsed.searchParams.set("authSource", authSource);
  }
  parsed.pathname = "/" + namespace;
  for (const [key, value] of Object.entries({
    serverSelectionTimeoutMS: "5000",
    connectTimeoutMS: "5000",
    socketTimeoutMS: "15000",
    retryWrites: "true",
  })) {
    for (const existing of [...parsed.searchParams.keys()])
      if (existing.toLowerCase() === key.toLowerCase())
        parsed.searchParams.delete(existing);
    parsed.searchParams.set(key, value);
  }
  const result = parsed.toString();
  if (!isExactTarget(result, namespace))
    throw new Error("Invalid isolated target");
  return result;
}

// Optional balanced batches of an explicitly selected complementary partition.
// Batch coverage requires every index against the same registered test order.
function integrationBatch(env) {
  if (env.TEAMS_IT_BATCH === undefined) return null;
  const match = /^([1-9]\d?)\/([1-9]\d?)$/.exec(env.TEAMS_IT_BATCH);
  if (
    !match ||
    !["core", "event-teams"].includes(env.TEAMS_IT_PARTITION) ||
    env.TEAMS_IT_EXPLORATORY === "1"
  )
    throw new Error("Invalid integration batch selection");
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (count < 2 || index > count)
    throw new Error("Invalid integration batch range");
  return { index, count };
}
function integrationBatchRange(total, batch) {
  if (batch.count > total) throw new Error("Empty integration batch");
  return {
    start: Math.floor(((batch.index - 1) * total) / batch.count),
    end: Math.floor((batch.index * total) / batch.count),
  };
}

// Named partitions are opt-in and complementary. Never treat a partition
// as the default complete suite, or combine it with exploratory experiments.
function integrationSuite(env) {
  integrationBatch(env);
  const partition = env.TEAMS_IT_PARTITION || "full";
  if (
    ![
      "full",
      "core",
      "event-teams",
      "identity-maintenance",
      "query-plans",
    ].includes(partition)
  )
    throw new Error("Unknown integration partition");
  if (env.TEAMS_IT_EXPLORATORY === "1") {
    if (partition !== "full")
      throw new Error("Exploratory tests cannot use a partition");
    return "exploratory";
  }
  return partition;
}

module.exports = {
  integrationSuite,
  integrationBatch,
  integrationBatchRange,
  createNamespace,
  isIsolatedName,
  isExactTarget,
  isolatedUrl,
};
