const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "../..");
const cache = path.join(root, "node_modules", ".cache", "teams-validation");

function digestFiles(files) {
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    const content = fs.readFileSync(path.join(root, file));
    hash.update(JSON.stringify([file, content.length]));
    hash.update(content);
  }
  return hash.digest("hex");
}

function runPackage(packageName, binaryName, args, options = {}) {
  const manifestPath = require.resolve(`${packageName}/package.json`);
  const manifest = require(manifestPath);
  const binary =
    typeof manifest.bin === "string" ? manifest.bin : manifest.bin[binaryName];
  if (!binary) throw new Error(`Missing local binary: ${binaryName}`);
  const result = spawnSync(
    process.execPath,
    [path.resolve(path.dirname(manifestPath), binary), ...args],
    { cwd: root, stdio: "inherit", ...options }
  );
  if (result.error) throw result.error;
  if (result.signal)
    throw new Error(`${binaryName} terminated by ${result.signal}`);
  return result.status ?? 1;
}

module.exports = { root, cache, digestFiles, runPackage };
