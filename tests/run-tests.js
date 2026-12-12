// Build only the selected offline test modules, then execute a fresh process.
const esbuild = require("esbuild");
const fs = require("node:fs/promises");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { scopes, parseArgs, selectSource } = require("./test-scopes");
const { executeSnapshot, watchTests } = require("./watch-tests");

async function buildAndRun() {
  const started = performance.now();
  const settings = parseArgs(process.argv.slice(2));
  if (settings.list) {
    console.log(["all", ...Object.keys(scopes)].join("\n"));
    return;
  }
  const root = path.resolve(__dirname, "..");
  const entry = path.join(__dirname, "run.ts");
  const selected = selectSource(
    await fs.readFile(entry, "utf8"),
    settings.scope
  );
  const recovery = selected.modules.includes(
    "./critical/activeGameRecoveryProcesses.test"
  );
  console.log(
    `Test scope: ${settings.scope} (${selected.modules.length} modules)`
  );
  const docs = path.join(root, "docs/ai");
  const options = {
    entryPoints: recovery
      ? [entry, path.join(__dirname, "integration/activeGameRecoveryWorker.ts")]
      : [entry],
    entryNames: "[name]",
    outdir: path.join(root, "dist/tests"),
    write: false,
    bundle: true,
    platform: "node",
    target: "node18",
    sourcemap: false,
    format: "cjs",
    external: ["sharp", "esbuild"],
    logLevel: "warning",
    tsconfig: path.join(root, "tsconfig.json"),
    nodePaths:
      process.env.NODE_PATH?.split(path.delimiter).filter(Boolean) ?? [],
    plugins: [
      {
        name: "offline-test-entry",
        setup(build) {
          build.onLoad({ filter: /(?:^|[\\/])run\.ts$/ }, async (args) => {
            if (args.path !== entry) return;
            const source = selectSource(
              await fs.readFile(entry, "utf8"),
              settings.scope
            );
            const watching = settings.watch || settings.check;
            const runtimeFiles = watching
              ? (await fs.readdir(docs))
                  .filter((name) => name.endsWith(".md"))
                  .map((name) => path.join(docs, name))
              : [];
            return {
              contents: source.contents,
              loader: "ts",
              resolveDir: __dirname,
              watchDirs: watching ? [docs] : [],
              watchFiles: watching
                ? [entry, path.join(root, "config.json"), ...runtimeFiles]
                : [],
            };
          });
        },
      },
    ],
  };
  const run = (result) =>
    executeSnapshot(options.outdir, result, {
      root,
      recovery,
      verbose: settings.verbose,
    });
  if (settings.watch || settings.check) {
    await watchTests(options, run, settings.check);
    return;
  }
  const buildStart = performance.now();
  const result = await esbuild.build(options);
  console.log(
    `Test bundling: ${(performance.now() - buildStart).toFixed(0)}ms`
  );
  process.exitCode = await run(result);
  console.log(
    `Total test workflow: ${(performance.now() - started).toFixed(0)}ms`
  );
}

buildAndRun().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
