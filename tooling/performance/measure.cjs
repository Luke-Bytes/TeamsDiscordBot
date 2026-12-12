// Local command timing. No command arguments, environment, or output are saved.
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { existsSync, mkdirSync, writeFileSync } = require("node:fs");
const { constants } = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { createInterface } = require("node:readline");

const phases = new Set([
  "inspection",
  "editing",
  "validation",
  "format",
  "changed-format",
  "lint",
  "changed-lint",
  "typecheck",
  "build",
  "tests",
]);
const temperatures = new Set(["cold", "warm", "unspecified"]);

function parseArgs(args) {
  const separator = args.indexOf("--");
  if (separator < 0 || separator === args.length - 1) {
    throw new Error("A command after -- is required.");
  }
  const options = {
    temperature: "unspecified",
    outputDir: path.resolve(__dirname, "../../.runtime/performance"),
  };
  const keys = {
    "--phase": "phase",
    "--temperature": "temperature",
    "--scope": "scope",
    "--output-dir": "outputDir",
  };
  const seen = new Set();
  for (let i = 0; i < separator; i += 2) {
    const key = Object.hasOwn(keys, args[i]) ? keys[args[i]] : undefined;
    const value = args[i + 1];
    if (!key || !value || i + 1 >= separator || seen.has(key)) {
      throw new Error("Invalid or duplicate timing option.");
    }
    seen.add(key);
    options[key] = value;
  }
  if (!phases.has(options.phase) || !temperatures.has(options.temperature)) {
    throw new Error("Invalid phase or temperature.");
  }
  if (
    options.scope !== undefined &&
    (options.phase !== "tests" || !/^[a-z][a-z0-9-]{0,63}$/.test(options.scope))
  ) {
    throw new Error("Scope must be a test scope identifier.");
  }
  return { options, command: args.slice(separator + 1) };
}

function executable(command) {
  const [file, ...args] = command;
  if (file === "node") {
    return [process.execPath, args];
  }
  if (file === "npm" && process.platform === "win32") {
    // Do not use shell:true or interpolate arbitrary arguments into cmd.exe.
    const candidates = [
      process.env.npm_execpath,
      path.join(
        path.dirname(process.execPath),
        "node_modules/npm/bin/npm-cli.js"
      ),
    ];
    const cli = candidates.find(
      (candidate) =>
        candidate &&
        path.basename(candidate) === "npm-cli.js" &&
        existsSync(candidate)
    );
    if (!cli) {
      throw new Error("npm CLI not found; invoke its JS entrypoint with node.");
    }
    return [process.execPath, [cli, ...args]];
  }
  return [file, args];
}

async function measure(options, command) {
  const [file, args] = executable(command);
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const child = spawn(file, args, {
    stdio: ["inherit", "pipe", "inherit"],
    shell: false,
  });
  let tests = null;
  let spawnError = false;
  // Forward normal output without saving it. Extract only numeric test totals.
  child.stdout.pipe(process.stdout, { end: false });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (options.phase !== "tests") return;
    const match = /^Finished: (\d+)\/(\d+) passed\.$/.exec(line);
    if (match) {
      const passed = Number(match[1]);
      const total = Number(match[2]);
      if (Number.isSafeInteger(total) && passed <= total) {
        tests = { passed, total };
      }
    }
  });
  child.on("error", () => {
    spawnError = true;
    console.error("Unable to start or signal the measured command.");
  });

  const forward = (signal) => child.kill(signal);
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  const result = await new Promise((resolve) => {
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  process.removeListener("SIGINT", forward);
  process.removeListener("SIGTERM", forward);
  lines.close();
  const record = {
    version: 1,
    startedAt,
    phase: options.phase,
    temperature: options.temperature,
    scope: options.scope ?? null,
    durationMs: Math.round(performance.now() - start),
    ...result,
    spawnError,
    tests,
  };
  // One exclusive file per invocation: concurrent agents never append to the
  // same file. No shared cache or build output is modified by the recorder.
  const json = JSON.stringify(record);
  console.log(`Timing: ${json}`);
  try {
    mkdirSync(options.outputDir, { recursive: true });
    writeFileSync(
      path.join(options.outputDir, `${randomUUID()}.json`),
      json + "\n",
      {
        flag: "wx",
      }
    );
  } catch {
    console.error("Unable to save timing record.");
    return result.exitCode || 1;
  }
  if (spawnError) return 1;
  return result.exitCode ?? 128 + (constants.signals[result.signal] ?? 1);
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--help") {
    console.log(
      "Usage: node tooling/performance/measure.cjs --phase PHASE " +
        "[--temperature cold|warm|unspecified] [--scope TEST_SCOPE] " +
        "[--output-dir DIR] -- COMMAND [ARGS...]"
    );
    console.log("Phases: " + [...phases].join(", "));
    return;
  }
  const { options, command } = parseArgs(process.argv.slice(2));
  process.exitCode = await measure(options, command);
}

main().catch((error) => {
  // Do not print arbitrary command arguments or child-process error objects.
  console.error(
    error instanceof Error &&
      [
        "A command after -- is required.",
        "Invalid or duplicate timing option.",
        "Invalid phase or temperature.",
        "Scope must be a test scope identifier.",
        "npm CLI not found; invoke its JS entrypoint with node.",
      ].includes(error.message)
      ? error.message
      : "Timing command failed."
  );
  process.exitCode = 1;
});
