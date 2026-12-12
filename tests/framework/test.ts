import { AsyncLocalStorage } from "node:async_hooks";

type Test = { name: string; fn: () => Promise<void> | void };
type ParallelGroup = { lanes: readonly (readonly Test[])[] };
type TestContext = { failure?: Error; finished: boolean };
const context = new AsyncLocalStorage<TestContext>();

// Preserve assertion and offline-guard failures even if production catches them.
export function recordTestFailure(error: Error): void {
  const current = context.getStore();
  if (current && !current.finished) current.failure ??= error;
  else {
    process.exitCode = 1;
    console.error("Failure outside an active test:", error);
  }
}
const registry: (Test | ParallelGroup)[] = [];
const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;
const realSetImmediate = global.setImmediate;
const realExit = process.exit.bind(process);

export function test(name: string, fn: () => Promise<void> | void) {
  registry.push({ name, fn });
}

/** Only for independent real-process scenarios, never tests with shared mocks,
 * globals or application singletons. Tests in a lane run in declared order. */
export function isolatedProcessGroup(lanes: readonly (readonly Test[])[]) {
  registry.push({ lanes });
}

export async function runAll() {
  let passed = 0;
  let stopped = false;
  const total = registry.reduce(
    (count, entry) =>
      count +
      ("lanes" in entry
        ? entry.lanes.reduce((n, lane) => n + lane.length, 0)
        : 1),
    0
  );
  const suiteStart = performance.now();
  // Direct/legacy entry points retain their previous verbose behaviour.
  const verbose = process.env.TEAMS_TEST_VERBOSE !== "0";
  const timings: { name: string; ms: number }[] = [];

  async function runTest(t: Test) {
    const start = performance.now();
    const current: TestContext = { finished: false };
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = 5_000;
      await Promise.race([
        Promise.resolve().then(() => context.run(current, t.fn)),
        new Promise<void>((_, reject) => {
          timeoutId = realSetTimeout(() => {
            timedOut = true;
            reject(new Error(`Test timeout after ${timeout}ms`));
          }, timeout);
        }),
      ]);
      if (current.failure) throw current.failure;
      if (verbose) console.log(`✓ ${t.name}`);
      passed++;
    } catch (e) {
      console.error(`✗ ${t.name}`);
      console.error(e);
      process.exitCode = 1;
      // Promise.race cannot cancel an in-flight test. Never schedule more
      // tests after a timeout; other active isolated lanes may finish.
      if (timedOut) {
        stopped = true;
        console.error(
          "Stopping suite after timeout to prevent cascading test failures."
        );
      }
    } finally {
      timings.push({ name: t.name, ms: performance.now() - start });
      current.finished = true;
      if (timeoutId) realClearTimeout(timeoutId);
    }
  }

  for (const entry of registry) {
    if (stopped) break;
    if ("lanes" in entry) {
      const { lanes } = entry;
      let next = 0;
      async function runLane() {
        while (!stopped && next < lanes.length) {
          const lane = lanes[next++];
          for (const t of lane) {
            if (stopped) break;
            await runTest(t);
          }
        }
      }
      // Bound child-process pressure; the race scenario itself spawns two.
      await Promise.all(
        Array.from({ length: Math.min(3, entry.lanes.length) }, runLane)
      );
    } else await runTest(entry);
  }

  if (total === 0) {
    console.error("No tests registered.");
    process.exitCode = 1;
  } else {
    console.log(`Finished: ${passed}/${total} passed.`);
  }
  console.log(
    `Test execution: ${(performance.now() - suiteStart).toFixed(0)}ms`
  );
  const slowest = timings
    .filter((t) => t.ms >= 100)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 10);
  if (slowest.length) {
    console.log("Slowest tests:");
    for (const t of slowest) console.log(`  ${t.ms.toFixed(0)}ms ${t.name}`);
  }
  realSetImmediate(() => {
    realExit(process.exitCode ?? 0);
  });
}
