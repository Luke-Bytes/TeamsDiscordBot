import { spawnSync } from "node:child_process";
import { buildSync } from "esbuild";
import { test } from "../framework/test";
import { withVirtualTimers } from "../framework/virtualTimers";
import { assert, assertEqual } from "../framework/assert";

// Separate processes are necessary: the real runner exits after the suite.
function runFixture(source: string) {
  const bundle = buildSync({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "ts" },
    write: false,
    bundle: true,
    platform: "node",
    format: "cjs",
  }).outputFiles[0].text;
  const child = spawnSync(process.execPath, ["-e", bundle], {
    encoding: "utf8",
    timeout: 2000,
  });
  assert(!child.error, "Fixture process must complete");
  return { status: child.status, output: child.stdout + child.stderr };
}

test("test runner fails empty suites and detects swallowed assertions and offline fetches", () => {
  const prefix = 'import { test, runAll } from "./tests/framework/test"; ';
  const empty = runFixture(prefix + "void runAll();");
  assertEqual(empty.status, 1, "Empty suite fails");
  assert(empty.output.includes("No tests registered"), "Empty suite is identified");

  const failed = runFixture(prefix +
    'import { assert } from "./tests/framework/assert"; ' +
    'import "./tests/framework/offlineEnvironment"; ' +
    'test("caught assertion", () => { try { assert(false, "sentinel"); } catch {} }); ' +
    'test("caught fetch", async () => { try { await fetch("https://invalid.example"); } catch {} }); ' +
    'test("ordinary success", () => {}); void runAll();');
  assertEqual(failed.status, 1, "Swallowed failures must fail the process");
  assert(failed.output.includes("✗ caught assertion") && failed.output.includes("✗ caught fetch"), "Both failures attributed to their tests");
  assert(failed.output.includes("Finished: 1/3 passed."), "Failure count is truthful");

  const passed = runFixture(prefix + 'test("valid", () => {}); void runAll();');
  assertEqual(passed.status, 0, "Valid suite succeeds");
  assert(passed.output.includes("Finished: 1/1 passed."), "Success count is truthful");
});

test("Isolated process lanes overlap, preserve dependencies and report individual failures", () => {
  const result = runFixture(`
    import { test, runAll, isolatedProcessGroup } from "./tests/framework/test";
    import { assert } from "./tests/framework/assert";
    let release: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let firstComplete = false;
    let otherComplete = false;
    isolatedProcessGroup([
      [
        { name: "first lane starts", fn: async () => {
          await gate;
          firstComplete = true;
        }},
        { name: "dependent lane step", fn: () => {
          assert(firstComplete && otherComplete, "dependency order");
        }},
      ],
      [{ name: "parallel caught failure", fn: () => {
        try { assert(false, "parallel sentinel"); } catch {}
        otherComplete = true;
        release();
      }}],
    ]);
    test("normal test after group", () => {
      assert(firstComplete && otherComplete, "all lanes finished before shared-state test");
    });
    void runAll();
  `);
  assertEqual(result.status, 1, "Parallel failure reaches exit status");
  assert(result.output.includes("✗ parallel caught failure"), "Failure attributed to its own lane");
  assert(result.output.includes("✓ dependent lane step"), "Dependent step completed");
  assert(result.output.includes("✓ normal test after group"), "Normal test resumed safely");
  assert(result.output.includes("Finished: 3/4 passed."), "Every individual test counted");
});

test("Virtual timers preserve deadline order, cancellation and restore the real clock", async () => {
  const originalSet = global.setTimeout;
  const originalClear = global.clearTimeout;
  const originalNow = Date.now;
  const observed: number[] = [];
  await withVirtualTimers(async () => {
    const start = Date.now();
    const cancelled = setTimeout(() => observed.push(-1), 5);
    clearTimeout(cancelled);
    setTimeout(() => observed.push(Date.now() - start), 20);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    observed.push(Date.now() - start);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  });
  assertEqual(observed.join(","), "10,20", "Virtual deadlines run in order; cancelled timer does not run");
  const sentinel = new Error("expected virtual timer failure");
  try {
    await withVirtualTimers(async () => { throw sentinel; });
    assert(false, "Virtual timer failure must propagate");
  } catch (error) {
    assertEqual(error, sentinel, "Original rejection is preserved");
  }
  assert(global.setTimeout === originalSet && global.clearTimeout === originalClear && Date.now === originalNow,
    "Global timer and clock functions restored even after failure");
});
