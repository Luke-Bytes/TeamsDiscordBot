// Build and run tests using esbuild
const esbuild = require("esbuild");
const path = require("path");

function buildOptions() {
  const entry = path.resolve(
    __dirname,
    process.env.NAVI_TEST_ONLY === "1" ? "navi-only.ts" : "run.ts"
  );
  console.log(`Test scope: ${path.basename(entry) === "navi-only.ts" ? "Navi only" : "full suite"}`);
  // Keep the focused suite from overwriting the full-suite bundle.
  const outfile = path.resolve(
    __dirname,
    "../dist/tests",
    path.basename(entry, ".ts") + ".js"
  );
  return {
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    target: "node18",
    sourcemap: false,
    format: "cjs",
    // The real-process integration suite builds a separate worker at runtime.
    // esbuild itself must stay external because its JS API resolves a native binary.
    external: ["sharp", "esbuild"],
    logLevel: "info",
    tsconfig: path.resolve(process.cwd(), "tsconfig.json"),
    // Allow isolated worktrees to reuse an explicitly supplied dependency tree.
    nodePaths:
      process.env.NODE_PATH?.split(path.delimiter).filter(Boolean) ?? [],
  };
}

async function buildAndRun() {
  const options = buildOptions();
  if (process.argv.includes("--watch") || process.argv.includes("--watch-check")) {
    await require("./watch-tests").watchTests(options, process.argv.includes("--watch-check"));
    return;
  }
  await esbuild.build(options);
  require(options.outfile);
}

buildAndRun().catch((e) => {
  console.error(e);
  process.exit(1);
});
