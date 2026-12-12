const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { root, cache, digestFiles, runPackage } = require("./shared.cjs");

const stampPath = path.join(cache, "prisma-client.json");
const generatedDir = "node_modules/.prisma/client";

function inputs() {
  return {
    hash: digestFiles([
      "prisma/schema.prisma",
      "package-lock.json",
      "package.json",
    ]),
    prisma: require("prisma/package.json").version,
    client: require("@prisma/client/package.json").version,
    platform: process.platform,
    arch: process.arch,
  };
}

function generatedFiles(dir) {
  return fs
    .readdirSync(path.join(root, dir), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return generatedFiles(file);
      if (!entry.isFile())
        throw new Error(`Unexpected generated client entry: ${file}`);
      return [file];
    });
}

function fingerprint(currentInputs) {
  const files = generatedFiles(generatedDir);
  for (const name of [
    "schema.prisma",
    "index.js",
    "index.d.ts",
    "package.json",
  ]) {
    if (!files.includes(`${generatedDir}/${name}`)) {
      throw new Error(`Missing generated Prisma client file: ${name}`);
    }
  }
  const generated = JSON.parse(
    fs.readFileSync(path.join(root, generatedDir, "package.json"), "utf8")
  );
  if (generated.version !== currentInputs.client) {
    throw new Error(
      "Generated Prisma client version differs from the installed client."
    );
  }
  return { ...currentInputs, generatedHash: digestFiles(files) };
}

// Prisma copies a formatted schema into its generated client. Use Prisma's
// own formatter on an ignored temporary copy, not a custom schema parser.
// This also rejects a generator redirected elsewhere while an old default
// client still happens to exist.
function verifyGeneratedSchema() {
  const directory = fs.mkdtempSync(path.join(cache, "schema-"));
  try {
    const schema = path.join(directory, "schema.prisma");
    fs.copyFileSync(path.join(root, "prisma/schema.prisma"), schema);
    const status = runPackage("prisma", "prisma", [
      "format",
      "--schema",
      schema,
    ]);
    if (status !== 0)
      throw new Error("Could not verify the generated Prisma schema.");
    const read = (file) =>
      fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").trimEnd();
    if (read(schema) !== read(path.join(root, generatedDir, "schema.prisma"))) {
      throw new Error(
        "The generated default Prisma client does not match prisma/schema.prisma."
      );
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function generate() {
  fs.rmSync(stampPath, { force: true });
  const before = inputs();
  const status = runPackage("prisma", "prisma", [
    "generate",
    "--no-hints",
    "--schema",
    "prisma/schema.prisma",
  ]);
  if (status !== 0) return status;
  fs.mkdirSync(cache, { recursive: true });
  verifyGeneratedSchema();
  const after = inputs();
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error(
      "Prisma generation inputs changed during generation; run npm run prisma:generate again."
    );
  }
  const tempStamp = `${stampPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempStamp, JSON.stringify(fingerprint(after)), {
      flag: "wx",
    });
    fs.renameSync(tempStamp, stampPath);
  } finally {
    fs.rmSync(tempStamp, { force: true });
  }
  return 0;
}

function verify() {
  try {
    const expected = JSON.parse(fs.readFileSync(stampPath, "utf8"));
    if (JSON.stringify(expected) !== JSON.stringify(fingerprint(inputs()))) {
      throw new Error("Prisma generation inputs or generated client changed");
    }
  } catch (error) {
    throw new Error(
      `Cannot verify the generated Prisma client: ${error.message}. Run npm run prisma:generate (or npm run build) first.`
    );
  }
  return 0;
}

try {
  const [mode, ...args] = process.argv.slice(2);
  if (args.length || !["generate", "verify"].includes(mode))
    throw new Error("Expected generate or verify");
  process.exitCode = mode === "generate" ? generate() : verify();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
