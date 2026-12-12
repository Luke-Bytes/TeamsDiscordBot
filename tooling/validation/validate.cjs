const path = require("node:path");
const fs = require("node:fs");
const { cache, root, digestFiles, runPackage } = require("./shared.cjs");
const { discoverChangedPaths, existingFiles } = require("./changed-files.cjs");

function typecheck(args = []) {
  // TypeScript tracks source/declaration content and compiler options itself.
  // External inputs that are not necessarily in the TS program get a separate
  // cache namespace, including the Prisma schema and dependency manifests.
  const inputs = [
    "tsconfig.json",
    "package.json",
    "package-lock.json",
    "prisma/schema.prisma",
  ];
  if (fs.existsSync(path.join(root, "node_modules/.package-lock.json"))) {
    inputs.push("node_modules/.package-lock.json");
  }
  const key = digestFiles(inputs);
  return runPackage("typescript", "tsc", [
    "--noEmit",
    "--incremental",
    "--tsBuildInfoFile",
    path.join(cache, `typecheck-${key}.tsbuildinfo`),
    ...args,
  ]);
}

function lint(args) {
  // ESLint's per-file result cache cannot detect a deleted/renamed import
  // target. Keep import/no-unresolved correct instead of reusing stale results.
  return runPackage("eslint", "eslint", args);
}

function format(args) {
  return runPackage("prettier", "prettier", args);
}

// Avoid Windows' command-line size limit without introducing per-file startup
// overhead for normal batches. Explicit scopes never widen to the whole repo.
function runBatches(run, flags, files) {
  let batch = [];
  let length = 0;
  let failed = false;
  for (const file of files) {
    // Worst-case Windows argument quoting, with room for executable and flags.
    const size = file.length * 2 + 3;
    if (length + size > 24000 && batch.length) {
      failed = run([...flags, ...batch]) !== 0 || failed;
      batch = [];
      length = 0;
    }
    batch.push(file);
    length += size;
  }
  if (batch.length) failed = run([...flags, ...batch]) !== 0 || failed;
  return failed ? 1 : 0;
}

function changed(mode, args) {
  const write = args.includes("--write");
  if (write && mode !== "format:changed")
    throw new Error("--write is only valid for format:changed");
  const names = args.filter((arg) => arg !== "--write");
  if (names.some((arg) => arg.startsWith("-")))
    throw new Error("Pass explicit file paths, not tool flags");
  const explicit = names.length > 0;
  const paths = explicit ? names : discoverChangedPaths();
  const { files, omitted } = existingFiles(paths, explicit);
  if (omitted.length) console.log(`Skipping ${omitted.length} deleted paths.`);
  console.log(
    `Selected ${files.length} existing file(s)${explicit ? " (explicit scope)" : " from Git"}.`
  );

  const lintFiles = files.filter((file) =>
    /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)
  );
  // Config/dependency changes can affect files outside the discovered set.
  // Explicit paths deliberately keep the caller's requested lint/format scope.
  const lintAll =
    !explicit &&
    (paths.some((file) =>
      /^(?:eslint\.config\.[^/]+|package(?:-lock)?\.json|tsconfig[^/]*\.json)$/.test(
        file
      )
    ) ||
      omitted.some((file) => /\.(?:[cm]?[jt]s|[jt]sx|json)$/i.test(file)));
  const formatAll =
    !explicit &&
    !write &&
    paths.some((file) =>
      /^(?:\.prettier(?:rc.*|ignore)|prettier\.config\.[^/]+|\.editorconfig|package(?:-lock)?\.json)$/.test(
        file
      )
    );

  let failed = false;
  if (mode !== "format:changed") {
    if (lintAll || lintFiles.length) {
      if (lintAll)
        console.log(
          "Linting the complete repository because configuration or import targets changed."
        );
      failed =
        runBatches(lint, [], lintAll ? ["."] : lintFiles) !== 0 || failed;
    } else {
      console.log("No lintable changed files.");
    }
  }
  if (mode !== "lint:changed") {
    if (formatAll || files.length) {
      failed =
        runBatches(
          format,
          [write ? "--write" : "--check", "--ignore-unknown"],
          formatAll ? ["."] : files
        ) !== 0 || failed;
    } else {
      console.log("No existing changed files to format.");
    }
  }
  if (mode === "check:changed") {
    console.log("Checking the complete TypeScript project (incremental).");
    failed = typecheck() !== 0 || failed;
  }
  return failed ? 1 : 0;
}

function main([mode, ...args]) {
  switch (mode) {
    case "lint":
      return lint(args.length ? args : ["."]);
    case "typecheck":
      return typecheck(args);
    case "lint:changed":
    case "format:changed":
    case "check:changed":
      return changed(mode, args);
    default:
      throw new Error(`Unknown validation mode: ${mode}`);
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
