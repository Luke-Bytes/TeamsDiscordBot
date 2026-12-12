const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { discoverChangedPaths, existingFiles } = require("./changed-files.cjs");

test("combines staged, unstaged and untracked names, preserving both rename sides", () => {
  const responses = [
    ["staged.ts", "old.ts", "renamed.ts", "removed.ts"],
    ["staged.ts", "modified.ts", "renamed.ts"],
    ["new file.ts", "name\twith\nwhitespace.ts"],
  ];
  const calls = [];
  const result = discoverChangedPaths((args) => {
    calls.push(args);
    return responses[calls.length - 1];
  });
  assert.deepEqual(calls, [
    ["diff", "--cached", "--name-only", "--no-renames", "-z", "--"],
    ["diff", "--name-only", "--no-renames", "-z", "--"],
    ["ls-files", "--others", "--exclude-standard", "-z"],
  ]);
  assert.deepEqual(result, [
    "modified.ts",
    "name\twith\nwhitespace.ts",
    "new file.ts",
    "old.ts",
    "removed.ts",
    "renamed.ts",
    "staged.ts",
  ]);
});

test("does not convert a Git failure into an empty successful selection", () => {
  assert.throws(
    () =>
      discoverChangedPaths(() => {
        throw new Error("git failed");
      }),
    /git failed/
  );
});

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "validation-files-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.writeFileSync(path.join(base, "file with spaces.ts"), "export {};\n");
  fs.writeFileSync(path.join(base, "-leading-dash.ts"), "export {};\n");
  fs.mkdirSync(path.join(base, "directory"));
  return base;
}

test("deleted and renamed-away paths are omitted; current files are deduplicated", (t) => {
  const base = fixture(t);
  const result = existingFiles(
    [
      "file with spaces.ts",
      "old name.ts",
      "deleted.ts",
      "-leading-dash.ts",
      "file with spaces.ts",
    ],
    false,
    base
  );
  assert.deepEqual(result, {
    files: ["./file with spaces.ts", "./-leading-dash.ts"],
    omitted: ["old name.ts", "deleted.ts"],
  });
});

test("explicit scope accepts absolute in-repo paths and rejects missing paths", (t) => {
  const base = fixture(t);
  assert.deepEqual(
    existingFiles([path.join(base, "file with spaces.ts")], true, base),
    {
      files: ["./file with spaces.ts"],
      omitted: [],
    }
  );
  assert.throws(() => existingFiles(["deleted.ts"], true, base), /ENOENT/);
});

test("outside paths, directories and non-regular files fail rather than being skipped", (t) => {
  const base = fixture(t);
  assert.throws(
    () => existingFiles(["../outside.ts"], true, base),
    /inside the checkout/
  );
  assert.throws(
    () => existingFiles(["directory"], false, base),
    /regular file/
  );
  if (process.platform !== "win32") {
    fs.symlinkSync(
      path.join(base, "file with spaces.ts"),
      path.join(base, "link.ts")
    );
    assert.throws(
      () => existingFiles(["link.ts"], false, base),
      /regular file/
    );
  }
});
