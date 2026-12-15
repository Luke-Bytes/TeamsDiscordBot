// Explicit opt-in only. Never pass the original database URL to a test worker.
const { spawn } = require("node:child_process");
const { resolve } = require("node:path");
const { MongoClient } = require("mongodb");
const { createReportVerifier } = require("./mongoReport");
const { discordGroups, selectDiscordGroups } = require("./discordGroups");
const {
  createNamespace,
  isIsolatedName,
  isExactTarget,
  isolatedUrl,
  integrationSuite,
  integrationBatch,
} = require("./mongoTarget");
require("dotenv").config({ quiet: true });

const root = resolve(__dirname, "../..");
const args = process.argv.slice(2);
const discord = args[0] === "--discord";
let gracefulChild = false;
let stopTimer;
let child;
let interrupted = false;

function stopChild() {
  if (!child) return;
  if (!gracefulChild) {
    child.kill("SIGKILL");
    return;
  }
  child.kill("SIGTERM");
  if (!stopTimer)
    stopTimer = setTimeout(() => {
      console.error(
        "Discord worker cleanup deadline exceeded; inspect its reported resource IDs."
      );
      child?.kill("SIGKILL");
    }, 30000);
}

function runChild(args, env, timeout, showResults = false, graceful = false) {
  return new Promise((resolveResult) => {
    if (interrupted) return resolveResult(1);
    gracefulChild = graceful;
    child = spawn(process.execPath, args, {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      console.error("Integration subprocess timed out.");
      stopChild();
    }, timeout);
    let pending = "";
    const report = createReportVerifier();
    child.stdout.on("data", (data) => {
      if (!showResults) return;
      pending += data.toString();
      const lines = pending.split("\n");
      pending = lines.pop();
      // Only the worker's fixed-format reports are forwarded. Prisma and
      // application diagnostics may contain connection configuration.
      for (const line of lines) {
        if (report.accept(line)) console.log(line);
      }
    });
    child.once("error", () => {
      clearTimeout(timer);
      clearTimeout(stopTimer);
      stopTimer = undefined;
      resolveResult(1);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(stopTimer);
      stopTimer = undefined;
      child = undefined;
      if (timedOut) resolveResult(1);
      else if (showResults && code === 0 && !report.complete()) {
        console.error(
          "Integration worker exited without a successful complete report."
        );
        resolveResult(1);
      } else resolveResult(code ?? 1);
    });
  });
}

async function main(group) {
  const namespace = createNamespace();
  const isIsolated = (name) => isIsolatedName(name) && name === namespace;
  let suite;
  try {
    if (process.argv.length > 2 && !discord)
      throw new Error("Invalid integration mode");
    suite = integrationSuite(process.env);
    if (discord && (suite !== "full" || integrationBatch(process.env)))
      throw new Error("Discord mode cannot be combined with Mongo partitions");
  } catch {
    console.error("Invalid integration suite selection.");
    return 1;
  }
  let source;
  try {
    source = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
    if (!source) throw new Error("Missing database configuration");
    isolatedUrl(source, namespace);
  } catch {
    console.error(
      "Integration configuration invalid or missing (TEST_DATABASE_URL/DATABASE_URL)."
    );
    return 1;
  }
  console.log(
    "Real MongoDB integration suite (" +
      (discord ? "Discord " + group : suite) +
      "): isolated database " +
      namespace
  );
  let client;
  let db;
  let ownsNamespace = false;
  let status = 1;
  const stop = () => {
    interrupted = true;
    stopChild();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    client = new MongoClient(source, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
      socketTimeoutMS: 15000,
    });
    try {
      await client.connect();
      await client.db(namespace).command({ ping: 1 });
    } catch (error) {
      // Authentication/configuration errors are failures, not an Atlas outage.
      const cause =
        error.cause || error.reason?.servers?.values().next().value?.error;
      if (
        [18, 13].includes(error.code) ||
        [18, 13].includes(cause?.code) ||
        /auth|credential|password/i.test(
          error.message + " " + (cause?.message || "")
        )
      ) {
        console.error(
          "Integration preflight failed: database authentication or permissions."
        );
        return 1;
      }
      if (
        /Network|ServerSelection|Timeout|DNS/i.test(error.name) ||
        /ENOTFOUND|ECONNREFUSED|ETIMEOUT|EAI_AGAIN|ESERVFAIL/i.test(
          error.code || ""
        )
      ) {
        console.error(
          "Integration suite unavailable: test database could not be reached. Atlas inactivity or cluster startup may be responsible."
        );
        return 2;
      }
      console.error(
        "Integration preflight failed (configuration or database error)."
      );
      return 1;
    }
    const url = isolatedUrl(
      source,
      namespace,
      client.options.credentials?.source
    );
    db = client.db(namespace);
    if (!isIsolated(db.databaseName))
      throw new Error("Unexpected database target");
    if ((await db.listCollections({}, { nameOnly: true }).toArray()).length)
      throw new Error("Isolated namespace already exists");
    // Only this freshly checked unique namespace may be created or dropped.
    ownsNamespace = true;
    const env = {
      ...process.env,
      DATABASE_URL: url,
      DATABASE_BACKUP_URL: "mongodb://127.0.0.1:1/disabled",
      TEST_DATABASE_URL: "",
      BOT_TOKEN: "integration-disabled",
      DOTENV_CONFIG_PATH: resolve(root, "tests/integration/no-runtime-env"),
      TEAMS_IT_NAMESPACE: namespace,
    };
    if (interrupted || !isExactTarget(env.DATABASE_URL, namespace))
      throw new Error("Interrupted or unsafe target");
    console.log(
      "Connectivity preflight passed; applying schema and indexes to isolated namespace."
    );
    const schemaStatus = await runChild(
      [
        require.resolve("prisma/build/index.js"),
        "db",
        "push",
        "--skip-generate",
        "--schema",
        "prisma/schema.prisma",
      ],
      env,
      60000
    );
    if (schemaStatus !== 0) {
      console.error(
        "Isolated schema setup failed: check database permissions and schema compatibility."
      );
    } else {
      status = await runChild(
        [
          "--require",
          require.resolve("tsx/cjs"),
          discord
            ? "tests/integration/discordWorker.ts"
            : "tests/integration/mongoWorker.ts",
        ],
        discord
          ? {
              ...env,
              BOT_TOKEN: process.env.BOT_TOKEN,
              TEAMS_IT_DISCORD: "1",
              TEAMS_IT_DISCORD_GROUP: group,
            }
          : env,
        // The complete-community ranking fixture adds a larger multi-season dataset.
        // Leave time for the parent to verify cleanup in bounded tool sessions.
        discord
          ? 240000
          : integrationBatch(process.env) || suite === "query-plans"
            ? 180000
            : 270000,
        true,
        discord
      );
    }
  } catch {
    console.error(
      "Integration setup or execution failed; no shared database fallback."
    );
  } finally {
    if (ownsNamespace) {
      try {
        if (!isIsolated(db.databaseName))
          throw new Error("Unsafe cleanup target");
        if (!(await db.dropDatabase()))
          throw new Error("Drop not acknowledged");
        if ((await db.listCollections({}, { nameOnly: true }).toArray()).length)
          throw new Error("Namespace not empty after drop");
        console.log("Fixture cleanup verified: isolated namespace dropped.");
      } catch {
        console.error(
          "Fixture cleanup failed for isolated namespace " +
            namespace +
            "; manual inspection required."
        );
        status = 1;
      }
    }
    try {
      await client?.close();
    } catch {
      status = 1;
    }
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  return interrupted ? 1 : status === 0 ? 0 : 1;
}

async function run() {
  if (!discord) return main();
  let groups;
  try {
    groups = selectDiscordGroups(args);
  } catch {
    console.error("Invalid Discord integration group selection.");
    return 1;
  }
  let passed = 0;
  for (const group of groups) {
    if (interrupted || (await main(group)) !== 0) {
      console.error(
        "Discord group failed: " + group + "; remaining groups not executed."
      );
      return 1;
    }
    passed += discordGroups[group];
  }
  console.log(
    "Discord " +
      (groups.length === Object.keys(discordGroups).length
        ? "complete suite"
        : "targeted group") +
      ": " +
      passed +
      "/" +
      passed +
      " passed; all executed groups cleaned."
  );
  return 0;
}

run().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    console.error("Integration runner failed.");
    process.exitCode = 1;
  }
);
