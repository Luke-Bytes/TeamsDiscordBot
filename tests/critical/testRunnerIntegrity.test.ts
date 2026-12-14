import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { parseArgs, selectSource, scopes } from "../test-scopes";
import { buildSync } from "esbuild";
import { test } from "../framework/test";
import { withVirtualTimers } from "../framework/virtualTimers";
import { assert, assertEqual } from "../framework/assert";

// Separate processes are necessary: the real runner exits after the suite.
function runFixture(source: string, verbose = true) {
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
    env: { ...process.env, TEAMS_TEST_VERBOSE: verbose ? "1" : "0" },
  });
  assert(!child.error, "Fixture process must complete");
  return { status: child.status, output: child.stdout + child.stderr };
}

test("test runner fails empty suites and detects swallowed assertions and offline fetches", () => {
  const prefix = 'import { test, runAll } from "./tests/framework/test"; ';
  const empty = runFixture(prefix + "void runAll();");
  assertEqual(empty.status, 1, "Empty suite fails");
  assert(
    empty.output.includes("No tests registered"),
    "Empty suite is identified"
  );

  const failed = runFixture(
    prefix +
      'import { assert } from "./tests/framework/assert"; ' +
      'import "./tests/framework/offlineEnvironment"; ' +
      'test("caught assertion", () => { try { assert(false, "sentinel"); } catch {} }); ' +
      'test("caught fetch", async () => { try { await fetch("https://invalid.example"); } catch {} }); ' +
      'test("ordinary success", () => {}); void runAll();'
  );
  assertEqual(failed.status, 1, "Swallowed failures must fail the process");
  assert(
    failed.output.includes("✗ caught assertion") &&
      failed.output.includes("✗ caught fetch"),
    "Both failures attributed to their tests"
  );
  assert(
    failed.output.includes("Finished: 1/3 passed."),
    "Failure count is truthful"
  );

  const passed = runFixture(prefix + 'test("valid", () => {}); void runAll();');
  assertEqual(passed.status, 0, "Valid suite succeeds");
  assert(
    passed.output.includes("Finished: 1/1 passed."),
    "Success count is truthful"
  );
  assert(
    passed.output.includes("✓ valid"),
    "Verbose output names successful tests"
  );
  const quiet = runFixture(
    prefix +
      'test("quiet success", () => {}); test("quiet failure", () => { throw new Error("sentinel detail"); }); void runAll();',
    false
  );
  assertEqual(quiet.status, 1, "Concise mode preserves exit status");
  assert(
    !quiet.output.includes("✓ quiet success"),
    "Concise mode omits success lines"
  );
  assert(
    quiet.output.includes("✗ quiet failure") &&
      quiet.output.includes("sentinel detail"),
    "Failure details remain visible"
  );
  assert(
    quiet.output.includes("Finished: 1/2 passed.") &&
      quiet.output.includes("Test execution:"),
    "Summary remains visible"
  );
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
  assert(
    result.output.includes("✗ parallel caught failure"),
    "Failure attributed to its own lane"
  );
  assert(
    result.output.includes("✓ dependent lane step"),
    "Dependent step completed"
  );
  assert(
    result.output.includes("✓ normal test after group"),
    "Normal test resumed safely"
  );
  assert(
    result.output.includes("Finished: 3/4 passed."),
    "Every individual test counted"
  );
});

test("focused runner selects ordered modules before bundling and rejects invalid scopes", () => {
  const source = readFileSync("tests/run.ts", "utf8");
  const full = selectSource(source, "all");
  assertEqual(
    parseArgs(["event-game"], {}).scope,
    "event-game",
    "Positional npm argument"
  );
  assertEqual(
    parseArgs(["--scope", "event-game"], {}).scope,
    "event-game",
    "Explicit scope"
  );
  assertEqual(parseArgs(["--scope=navi"], {}).scope, "navi", "Equals syntax");
  assertEqual(
    parseArgs([], { NAVI_TEST_ONLY: "1" }).scope,
    "navi",
    "Legacy Navi script"
  );
  assertEqual(parseArgs([], {}).scope, "all", "Default full suite");
  for (const args of [
    ["--scope"],
    ["--scope="],
    ["unknown"],
    ["navi", "all"],
    ["--typo"],
  ]) {
    let rejected = false;
    try {
      parseArgs(args, {});
    } catch {
      rejected = true;
    }
    assert(rejected, "Invalid arguments must fail: " + args.join(" "));
  }
  for (const scope of Object.keys(scopes)) {
    const selected = selectSource(source, scope);
    assert(
      selected.modules.length > 0 &&
        selected.modules.length < full.modules.length,
      scope + " selects a proper subset"
    );
    assertEqual(
      selected.modules.join(","),
      full.modules
        .filter((name: string) => selected.modules.includes(name))
        .join(","),
      scope + " preserves full-suite order"
    );
    for (const guard of ["offlineEnvironment", "offlinePrisma"]) {
      const index = selected.contents.indexOf(
        'import "./framework/' + guard + '"'
      );
      assert(
        index >= 0 && index < selected.contents.indexOf(selected.modules[0]),
        guard + " precedes test modules"
      );
    }
  }
  for (const directory of ["cases", "critical"]) {
    for (const file of readdirSync(`tests/${directory}`).filter((name) =>
      name.endsWith(".test.ts")
    )) {
      assert(
        full.modules.includes(`./${directory}/${file.slice(0, -3)}`),
        `Unregistered offline test: ${file}`
      );
    }
  }
  for (const [scope, names] of Object.entries({
    "game-lifecycle": [
      "gameNoElo",
      "eloUtilBreakdown",
      "winStreakAppliedOnCurrentWin",
      "winnerCommandConfirm",
      "delayedBan",
      "matchPersistenceAtomic",
    ],
    commands: ["helpCommand", "utils", "vcCommand"],
    "player-information": [
      "profileCommand",
      "historyCommand",
      "leaderboardMemory",
    ],
    moderation: ["modCheckCommand", "punishExpungeCommand"],
    "player-registration": ["eventGameIdentity", "identityMutationSafety"],
    recovery: ["matchPersistenceAtomic", "singleUseOperations"],
  })) {
    const selected = selectSource(source, scope);
    for (const name of names)
      assert(
        selected.modules.some((module: string) =>
          module.endsWith(`/${name}.test`)
        ),
        `${scope} misses ${name}`
      );
  }
  const event = selectSource(source, "event-game");
  assert(event.contents.includes("eventGameRules.test"), "Event game coverage");
  assert(
    !event.contents.includes("aiAssistant.test") &&
      !event.contents.includes("activeGameRecoveryProcesses.test"),
    "Unrelated modules not imported"
  );
  let emptyRejected = false;
  try {
    selectSource('import "./framework/offlineEnvironment";', "event-game");
  } catch {
    emptyRejected = true;
  }
  assert(emptyRejected, "Empty module selection must fail");
  for (const args of [["--scope"], ["--scope", "not-a-scope"]]) {
    const child = spawnSync(process.execPath, ["tests/run-tests.js", ...args], {
      encoding: "utf8",
      timeout: 2000,
    });
    assert(!child.error, "Invalid CLI invocation must terminate");
    assertEqual(child.status, 1, "Invalid CLI invocation fails");
    assert(
      !child.stdout.includes("Test bundling:"),
      "Invalid scope fails before bundling"
    );
  }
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
  assertEqual(
    observed.join(","),
    "10,20",
    "Virtual deadlines run in order; cancelled timer does not run"
  );
  const sentinel = new Error("expected virtual timer failure");
  try {
    await withVirtualTimers(async () => {
      throw sentinel;
    });
    assert(false, "Virtual timer failure must propagate");
  } catch (error) {
    assertEqual(error, sentinel, "Original rejection is preserved");
  }
  assert(
    global.setTimeout === originalSet &&
      global.clearTimeout === originalClear &&
      Date.now === originalNow,
    "Global timer and clock functions restored even after failure"
  );
});
