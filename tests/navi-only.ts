// Historical standalone entry: delegate to the same scope registry as the CLI.
// Run from the repository root, just like tests/run-tests.js.
import { spawnSync } from "node:child_process";
import path from "node:path";

const child = spawnSync(
  process.execPath,
  [
    path.resolve(process.cwd(), "tests/run-tests.js"),
    "--scope",
    "navi",
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" }
);
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
