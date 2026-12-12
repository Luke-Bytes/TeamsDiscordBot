const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const cli = path.join(__dirname, "measure.cjs");

function run(t, options, command) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "teamsbot-timing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    [cli, "--output-dir", dir, ...options, "--", ...command],
    { encoding: "utf8", timeout: 10000 }
  );
  assert.ifError(result.error);
  const files = readdirSync(dir);
  return {
    result,
    files,
    records: files.map((file) =>
      JSON.parse(readFileSync(path.join(dir, file), "utf8"))
    ),
  };
}

test("records duration and numeric test totals without storing child output or arguments", (t) => {
  const { result, records } = run(
    t,
    ["--phase", "tests", "--temperature", "warm", "--scope", "event-game"],
    [
      "node",
      "-e",
      'console.log("sensitive-output"); console.log("Finished: 2/3 passed."); process.exitCode = 7;',
      "sensitive-argument",
    ]
  );
  assert.equal(result.status, 7);
  assert.match(result.stdout, /sensitive-output/);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.phase, "tests");
  assert.equal(record.temperature, "warm");
  assert.equal(record.scope, "event-game");
  assert.equal(record.exitCode, 7);
  assert.equal(record.signal, null);
  assert.equal(record.spawnError, false);
  assert.deepEqual(record.tests, { passed: 2, total: 3 });
  assert.ok(Number.isFinite(record.durationMs) && record.durationMs >= 0);
  assert.ok(Number.isFinite(Date.parse(record.startedAt)));
  assert.doesNotMatch(JSON.stringify(record), /sensitive-/);
});

test("successful non-test command has no test count or scope", (t) => {
  const { result, records } = run(
    t,
    ["--phase", "typecheck", "--temperature", "cold"],
    ["node", "-e", 'console.log("Finished: 10/10 passed.");']
  );
  assert.equal(result.status, 0);
  assert.equal(records.length, 1);
  assert.equal(records[0].temperature, "cold");
  assert.equal(records[0].tests, null);
  assert.equal(records[0].scope, null);
});

test("runs npm without a shell on supported platforms", (t) => {
  const { result, records } = run(
    t,
    ["--phase", "inspection"],
    ["npm", "--version"]
  );
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^\d+\.\d+\.\d+/);
  assert.equal(records.length, 1);
  assert.equal(records[0].exitCode, 0);
});

test("missing command is a recorded failure", (t) => {
  const { result, records } = run(
    t,
    ["--phase", "build"],
    [path.join(os.tmpdir(), "missing-teamsbot-command-xyz")]
  );
  assert.equal(result.status, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0].spawnError, true);
  assert.equal(records[0].temperature, "unspecified");
});

test("rejects invalid options without executing a command", (t) => {
  const { result, files } = run(
    t,
    ["--phase", "lint", "--scope", "full"],
    ["node", "-e", 'console.log("unexpected-execution");']
  );
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /unexpected-execution/);
  assert.deepEqual(files, []);
});
