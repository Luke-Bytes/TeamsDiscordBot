// Incremental builds, but always execute tests in a fresh Node process.
const esbuild = require("esbuild");
const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { performance } = require("node:perf_hooks");

async function executeSnapshot(output, result, { root, recovery, verbose }) {
  // Neither a rebuild nor another runner can overwrite a live test bundle.
  await fs.mkdir(output, { recursive: true });
  const directory = await fs.mkdtemp(path.join(output, "run-"));
  try {
    await Promise.all(
      result.outputFiles.map((file) =>
        fs.writeFile(
          path.join(directory, path.basename(file.path)),
          file.contents
        )
      )
    );
    const env = { ...process.env, TEAMS_TEST_VERBOSE: verbose ? "1" : "0" };
    if (recovery) env.TEAMS_TEST_PREBUILT_RECOVERY = "1";
    else delete env.TEAMS_TEST_PREBUILT_RECOVERY;
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(directory, "run.js")], {
        cwd: root,
        env,
        stdio: "inherit",
      });
      child.once("error", reject);
      child.once("close", (code) => resolve(code ?? 1));
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function watchTests(base, execute, check = false) {
  let pending;
  let running;
  let stopping = false;
  let lastStatus = 0;
  let buildFailed = false;
  let context;
  let buildStart;

  function drain() {
    if (running || stopping || !pending) return;
    const result = pending;
    pending = undefined;
    running = execute(result)
      .then((status) => {
        lastStatus = status;
        console.log(`Watch test exit: ${status}`);
      })
      .catch((error) => {
        lastStatus = 1;
        console.error("Watch test execution failed:", error);
      })
      .finally(() => {
        running = undefined;
        drain();
      });
  }

  const options = {
    ...base,
    plugins: [
      ...base.plugins,
      {
        name: "offline-test-watch",
        setup(build) {
          build.onStart(() => {
            buildStart = performance.now();
          });
          build.onEnd((result) => {
            console.log(
              `Watch build: ${(performance.now() - buildStart).toFixed(0)}ms`
            );
            buildFailed = result.errors.length > 0;
            if (buildFailed) {
              pending = undefined;
              return;
            }
            if (!check && !stopping) {
              pending = result;
              drain();
            }
          });
        },
      },
    ],
  };
  context = await esbuild.context(options);
  if (check) {
    try {
      await context.rebuild();
      const result = await context.rebuild();
      process.exitCode = await execute(result);
    } finally {
      await context.dispose();
    }
    return;
  }
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    pending = undefined;
    await context.dispose();
    await running;
    process.exitCode = buildFailed ? 1 : lastStatus;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await context.watch();
    console.log("Watching test sources; Ctrl+C to stop.");
  } catch (error) {
    await stop();
    throw error;
  }
}

module.exports = { executeSnapshot, watchTests };
