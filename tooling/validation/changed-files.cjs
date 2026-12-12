const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { root } = require("./shared.cjs");

function gitPaths(args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr || result.signal}`
    );
  }
  return result.stdout.split("\0").filter(Boolean);
}

function discoverChangedPaths(readPaths = gitPaths) {
  // --no-renames reports both sides, including the old path for invalidation.
  // NUL delimiters preserve filenames with spaces, tabs and newlines.
  return [
    ...new Set([
      ...readPaths([
        "diff",
        "--cached",
        "--name-only",
        "--no-renames",
        "-z",
        "--",
      ]),
      ...readPaths(["diff", "--name-only", "--no-renames", "-z", "--"]),
      ...readPaths(["ls-files", "--others", "--exclude-standard", "-z"]),
    ]),
  ].sort();
}

function existingFiles(paths, explicit, base = root) {
  const files = [];
  const omitted = [];
  for (const name of paths) {
    const absolute = path.resolve(base, name);
    const relative = path.relative(base, absolute);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(`Expected a file inside the checkout: ${name}`);
    }
    let stat;
    try {
      stat = fs.lstatSync(absolute);
    } catch (error) {
      if (error.code !== "ENOENT" || explicit) throw error;
      omitted.push(name);
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Expected a regular file: ${name}`);
    }
    // Reject symlinked parent directories that would escape the checkout.
    const real = path.relative(
      fs.realpathSync(base),
      fs.realpathSync(absolute)
    );
    if (
      real === ".." ||
      real.startsWith(`..${path.sep}`) ||
      path.isAbsolute(real)
    ) {
      throw new Error(`File resolves outside the checkout: ${name}`);
    }
    files.push(`./${relative.split(path.sep).join("/")}`);
  }
  return { files: [...new Set(files)], omitted };
}

module.exports = { discoverChangedPaths, existingFiles };
