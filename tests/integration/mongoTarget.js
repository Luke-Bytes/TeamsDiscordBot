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

module.exports = {
  createNamespace,
  isIsolatedName,
  isExactTarget,
  isolatedUrl,
};
