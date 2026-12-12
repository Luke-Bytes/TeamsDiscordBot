// Incremental builds, but always execute tests in a fresh Node process.
const esbuild = require("esbuild");
const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { performance } = require("node:perf_hooks");

async function watchTests(base, check = false) {
  const root = path.resolve(__dirname, "..");
  const output = path.dirname(base.outfile);
  const full = path.basename(base.outfile) === "run.js";
  const entry = base.entryPoints[0];
  const options = {
    ...base,
    entryPoints: full
      ? [entry, path.join(__dirname, "integration/activeGameRecoveryWorker.ts")]
      : [entry],
    entryNames: "[name]",
    outdir: output,
    write: false,
    logLevel: "warning",
  };
  delete options.outfile;
  let pending;
  let running;
  let stopping = false;
  let lastStatus = 0;
  let buildFailed = false;
  let context;
  let buildStart;
  const watchedDocs = path.join(root, "docs/ai");

  async function execute(result) {
    // Each build is an immutable snapshot. A rebuild cannot overwrite files
    // used by a running test or any of its recovery subprocesses.
    await fs.mkdir(output, { recursive: true });
    const directory = await fs.mkdtemp(path.join(output, "watch-"));
    try {
      await Promise.all(result.outputFiles.map((file) =>
        fs.writeFile(path.join(directory, path.basename(file.path)), file.contents)
      ));
      const env = { ...process.env };
      if (full) env.TEAMS_TEST_PREBUILT_RECOVERY = "1";
      else delete env.TEAMS_TEST_PREBUILT_RECOVERY;
      return await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(directory, path.basename(base.outfile))], {
          cwd: root, env, stdio: "inherit",
        });
        child.once("error", reject);
        child.once("close", (code) => resolve(code ?? 1));
      });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  function drain() {
    if (running || stopping || !pending) return;
    const result = pending;
    pending = undefined;
    running = execute(result).then((status) => {
      lastStatus = status;
      console.log(`Watch test exit: ${status}`);
    }).catch((error) => {
      lastStatus = 1;
      console.error("Watch test execution failed:", error);
    }).finally(() => {
      running = undefined;
      drain();
    });
  }

  options.plugins = [{
    name: "offline-test-watch",
    setup(build) {
      build.onStart(() => { buildStart = performance.now(); });
      // Knowledge and config are runtime reads rather than bundled imports.
      build.onLoad({ filter: /(?:^|[\\/])(?:run|navi-only)\.ts$/ }, async (args) => {
        if (args.path !== entry) return;
        const docs = (await fs.readdir(watchedDocs)).filter((name) => name.endsWith(".md"));
        return {
          contents: await fs.readFile(entry, "utf8"),
          loader: "ts",
          resolveDir: path.dirname(entry),
          watchDirs: [watchedDocs],
          watchFiles: [...docs.map((name) => path.join(watchedDocs, name)), path.join(root, "config.json")],
        };
      });
      build.onEnd((result) => {
        console.log(`Watch build: ${(performance.now() - buildStart).toFixed(0)}ms`);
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
  }];

  context = await esbuild.context(options);
  if (check) {
    // Reproducible cold/warm benchmark of the same watch context.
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

module.exports = { watchTests };
