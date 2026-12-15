import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  createNamespace,
  isIsolatedName,
  isExactTarget,
  isolatedUrl,
  integrationSuite,
  integrationBatch,
  integrationBatchRange,
} from "../integration/mongoTarget";
import { createReportVerifier } from "../integration/mongoReport";
import ConnectionString from "mongodb-connection-string-url";
import nodeAssert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertDiscordTarget,
  DiscordRunLedger,
  withDiscordCleanup,
  acquireDiscordLock,
} from "../integration/discordSafety";

const testGuild = "123456789012345670";
const testBot = "123456789012345671";
const channelId = "123456789012345672";
const roleId = "123456789012345673";

test("live Discord target requires enabled exact guild, app identity and matching anchors", () => {
  const verify = (
    dev = { enabled: true, guildId: testGuild },
    bot = { id: testBot, bot: true },
    application = testBot,
    guild = { id: testGuild, features: [] as string[] },
    anchors = [
      { configured: [channelId], fetched: [channelId] },
      { configured: [roleId], fetched: [roleId] },
    ]
  ) => assertDiscordTarget(dev, testBot, bot, application, guild, anchors);
  verify();
  nodeAssert.throws(() => verify({ enabled: false, guildId: testGuild }));
  nodeAssert.throws(() => verify({ enabled: true, guildId: "" }));
  nodeAssert.throws(() => verify(undefined, { id: roleId, bot: true }));
  nodeAssert.throws(() => verify(undefined, { id: testBot, bot: false }));
  nodeAssert.throws(() => verify(undefined, undefined, roleId));
  nodeAssert.throws(() =>
    verify(undefined, undefined, undefined, { id: roleId, features: [] })
  );
  nodeAssert.throws(() =>
    verify(undefined, undefined, undefined, {
      id: testGuild,
      features: ["DISCOVERABLE"],
    })
  );
  nodeAssert.throws(() =>
    verify(undefined, undefined, undefined, undefined, [
      { configured: [channelId], fetched: [] },
      { configured: [roleId], fetched: [roleId] },
    ])
  );
});

test("live Discord ledger rejects untracked channels and deletes exact owned resources only", async () => {
  const ledger = new DiscordRunLedger();
  nodeAssert.throws(() => ledger.require(channelId));
  nodeAssert.throws(() =>
    ledger.record({ id: channelId, kind: "text", parentId: testGuild })
  );
  ledger.record({ id: testGuild, kind: "category" });
  ledger.record({ id: channelId, kind: "text", parentId: testGuild });
  ledger.record({ id: roleId, kind: "role" });
  nodeAssert.throws(() => ledger.record({ id: roleId, kind: "role" }));
  const present = new Set([testGuild, channelId, roleId, testBot]);
  const removed: string[] = [];
  nodeAssert.deepEqual(
    await ledger.cleanup(
      async (r) => {
        removed.push(r.id);
        present.delete(r.id);
      },
      async (r) => !present.has(r.id)
    ),
    []
  );
  nodeAssert.deepEqual(removed, [channelId, roleId, testGuild]);
  nodeAssert.deepEqual([...present], [testBot]);
});

test("live Discord cleanup runs after assertion failure and unverified cleanup fails the run", async () => {
  let cleaned = false;
  await nodeAssert.rejects(
    withDiscordCleanup(
      async () => {
        throw new Error("synthetic assertion");
      },
      async () => {
        cleaned = true;
        return [];
      }
    ),
    /synthetic assertion/
  );
  nodeAssert.equal(cleaned, true);
  const ledger = new DiscordRunLedger();
  ledger.record({ id: roleId, kind: "role" });
  ledger.uncertain.add("uncertain-create");
  const failed = await ledger.cleanup(
    async () => {
      throw new Error("unavailable");
    },
    async () => false
  );
  nodeAssert.deepEqual(failed, ["uncertain-create", roleId]);
  await nodeAssert.rejects(
    withDiscordCleanup(
      async () => "passed",
      async () => failed
    ),
    /cleanup unverified/
  );
});

test("live Discord lock rejects overlapping runs and permits a verified successor", () => {
  const guild = String(100000000000000000n + BigInt(process.pid));
  const release = acquireDiscordLock(guild, testBot, "offline-synthetic");
  try {
    nodeAssert.throws(() => acquireDiscordLock(guild, testBot, "overlap"));
  } finally {
    release();
  }
  acquireDiscordLock(guild, testBot, "successor")();
});

test("live Discord worker is opt-in and not in default offline registry", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  nodeAssert.equal(pkg.scripts.tests, "node tests/run-tests.js");
  nodeAssert.equal(
    pkg.scripts["tests:discord"],
    "node tests/integration/run-mongo.js --discord"
  );
  nodeAssert(!readFileSync("tests/run.ts", "utf8").includes("discordWorker"));
});

test("live Mongo integration partition selection is explicit and fails closed", () => {
  assertEqual(integrationSuite({}), "full", "Default suite stays complete");
  assertEqual(
    integrationSuite({ TEAMS_IT_PARTITION: "core" }),
    "core",
    "Explicit core partition"
  );
  assertEqual(
    integrationSuite({ TEAMS_IT_PARTITION: "event-teams" }),
    "event-teams",
    "Explicit event-team partition"
  );
  assertEqual(
    integrationSuite({ TEAMS_IT_PARTITION: "identity-maintenance" }),
    "identity-maintenance",
    "Explicit focused identity maintenance selection"
  );
  assertEqual(
    integrationSuite({ TEAMS_IT_PARTITION: "query-plans" }),
    "query-plans",
    "Explicit query plan fixture selection"
  );
  assertEqual(
    integrationSuite({ TEAMS_IT_EXPLORATORY: "1" }),
    "exploratory",
    "Existing exploratory selection"
  );
  for (const env of [
    { TEAMS_IT_PARTITION: "typo" },
    { TEAMS_IT_PARTITION: "event-teams", TEAMS_IT_EXPLORATORY: "1" },
    { TEAMS_IT_PARTITION: "core", TEAMS_IT_EXPLORATORY: "1" },
    { TEAMS_IT_PARTITION: "identity-maintenance", TEAMS_IT_EXPLORATORY: "1" },
    { TEAMS_IT_PARTITION: "query-plans", TEAMS_IT_EXPLORATORY: "1" },
    { TEAMS_IT_PARTITION: "query-plans", TEAMS_IT_BATCH: "1/2" },
  ]) {
    let rejected = false;
    try {
      integrationSuite(env);
    } catch {
      rejected = true;
    }
    assert(rejected, "Invalid selection cannot silently skip tests");
  }
});

test("live Mongo batches cover each selected case once and fail closed", () => {
  const visited: number[] = [];
  for (let index = 1; index <= 4; index++) {
    const batch = integrationBatch({
      TEAMS_IT_PARTITION: "core",
      TEAMS_IT_BATCH: `${index}/4`,
    })!;
    const { start, end } = integrationBatchRange(13, batch);
    for (let i = start; i < end; i++) visited.push(i);
  }
  assertEqual(
    visited.join(","),
    Array.from({ length: 13 }, (_, i) => i).join(","),
    "No skipped or overlapping cases"
  );
  for (const value of ["", "0/4", "5/4", "1/1", "01/4", "1/0"]) {
    let rejected = false;
    try {
      integrationSuite({ TEAMS_IT_PARTITION: "core", TEAMS_IT_BATCH: value });
    } catch {
      rejected = true;
    }
    assert(rejected, "Invalid batches fail closed");
  }
  let rejected = false;
  try {
    integrationSuite({ TEAMS_IT_BATCH: "1/2" });
  } catch {
    rejected = true;
  }
  assert(rejected, "Default full suite cannot silently become partial");
  rejected = false;
  try {
    integrationBatchRange(2, { index: 1, count: 3 });
  } catch {
    rejected = true;
  }
  assert(rejected, "Empty batches rejected");
});

test("live Mongo target isolation rejects shared or unrelated database namespaces", () => {
  const name = createNamespace();
  assert(
    isIsolatedName(name),
    "Generated namespace conforms to the safety contract"
  );
  assert(name.length <= 38, "Namespace fits Atlas database limits");
  assert(name !== createNamespace(), "Run namespaces differ");
  const original =
    "mongodb+srv://test:synthetic@cluster.example.com/development";
  const target = isolatedUrl(original, name, "admin");
  assert(
    isExactTarget(target, name),
    "Only exact generated target is accepted"
  );
  assert(!isExactTarget(original, name), "Shared database is not the target");
  assert(
    !isExactTarget(target, createNamespace()),
    "Other integration runs are not the target"
  );
  assert(
    !isExactTarget("not-a-mongodb-url", name),
    "Malformed URLs fail closed"
  );
  assert(!isIsolatedName("development"), "Shared database name rejected");
  let rejected = false;
  try {
    isolatedUrl(original, "development", "admin");
  } catch {
    rejected = true;
  }
  assert(rejected, "Shared database cannot be produced");
  rejected = false;
  try {
    isolatedUrl(target, name, "admin");
  } catch {
    rejected = true;
  }
  assert(rejected, "Existing matching target cannot be reused");
});

test("live Mongo URL rewrite retains credentials hosts and effective auth database with bounded options", () => {
  const name = createNamespace();
  const original =
    "mongodb://tester:p%40ss@host1:27017,host2:27018/development?replicaSet=rs0&authSource=old&ServerSelectionTimeoutMS=90000&retryWrites=false";
  const rewritten = isolatedUrl(original, name, "auth-db");
  const parsed = new ConnectionString(rewritten);
  assertEqual(parsed.username, "tester", "User retained");
  assertEqual(parsed.password, "p%40ss", "Encoded password retained");
  assertEqual(
    parsed.hosts.join(","),
    "host1:27017,host2:27018",
    "Replica hosts retained"
  );
  assertEqual(
    parsed.searchParams.get("authSource"),
    "auth-db",
    "Resolved auth context retained"
  );
  assertEqual(
    parsed.searchParams.get("replicaSet"),
    "rs0",
    "Replica set retained"
  );
  assertEqual(
    parsed.searchParams.get("serverSelectionTimeoutMS"),
    "5000",
    "Selection timeout bounded"
  );
  assertEqual(
    parsed.searchParams.get("socketTimeoutMS"),
    "15000",
    "Socket timeout bounded"
  );
  assertEqual(
    parsed.searchParams.get("retryWrites"),
    "true",
    "Retryable writes enabled"
  );
  assert(isExactTarget(rewritten, name), "Exact namespace retained");
});

test("live Mongo parent requires a complete observed worker report", () => {
  const ready = "IT READY real Prisma worker";
  const pass = "IT PASS actual test";
  const total = "IT TOTAL 1/1 passed";
  const verify = (lines: string[]) => {
    const report = createReportVerifier();
    for (const line of lines) report.accept(line);
    return report.complete();
  };
  assert(verify([ready, pass, total]), "Complete report accepted");
  for (const lines of [
    [ready, total],
    [ready, pass],
    [pass, total],
    [pass, ready, total],
    [ready, pass, "IT TOTAL 2/2 passed"],
    [ready, pass, pass, "IT TOTAL 2/2 passed"],
    [ready, pass, "IT TOTAL 1/2 passed"],
    [ready, pass, total, total],
    [ready, pass, total, "IT PASS late test"],
    [ready, pass, total, "IT FAIL worker cleanup"],
    [ready, ready, pass, total],
    [ready, "IT TOTAL 0/0 passed"],
  ])
    assert(!verify(lines), "Incomplete or inconsistent report rejected");
  const report = createReportVerifier();
  assert(
    !report.accept("Unfiltered database diagnostics"),
    "Raw diagnostics suppressed"
  );
});
