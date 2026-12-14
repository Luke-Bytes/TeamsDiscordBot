const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { checkNavigation, registeredCommands } = require("./navigation.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "navigation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function put(file, content) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  put(
    "docs/agent-navigation.md",
    "[Commands](navigation/commands.md)\n[Feature](navigation/feature.md)\n"
  );
  put(
    "docs/navigation/commands.md",
    "| /example | ExampleCommand | detail |\n"
  );
  put(
    "docs/navigation/feature.md",
    "[Source](../../src/commands/ExampleCommand.ts)\n`src/commands/ExampleCommand.ts#execute`\n`tests:focused -- example`\n"
  );
  put(
    "src/commands/CommandHandler.ts",
    'import Example from "./ExampleCommand";\nclass CommandHandler {\n  example = new Example();\n  loadCommands() { this.commands = [this.example]; }\n}\n'
  );
  put(
    "src/commands/ExampleCommand.ts",
    'class Example { public name = "example"; }\n'.replace(
      "{ public",
      "{\n public"
    )
  );
  return { root, put, check: () => checkNavigation(root, { example: [] }) };
}

test("valid routes, scopes, command and exact paths pass", (t) => {
  const { root, check } = fixture(t);
  assert.deepEqual(check(), []);
  assert.deepEqual(registeredCommands(root), [
    { name: "example", handler: "ExampleCommand" },
  ]);
});

test("native user context menu is not a slash-command index entry", (t) => {
  const { root, put, check } = fixture(t);
  put(
    "src/commands/CommandHandler.ts",
    'import Example from "./ExampleCommand";\nimport { Context } from "./ContextCommand";\nclass CommandHandler {\n example = new Example();\n context = new Context("View profile");\n loadCommands() { this.commands = [this.example, this.context]; }\n}\n'
  );
  put(
    "src/commands/ContextCommand.ts",
    "export class Context {\n constructor(name) { this.data = new ContextMenuCommandBuilder().setName(name); }\n}\n"
  );
  assert.deepEqual(check(), []);
  assert.deepEqual(registeredCommands(root), [
    { name: "example", handler: "ExampleCommand" },
  ]);
});

test("broken links, path casing and unknown scopes report file and line", (t) => {
  const { put, check } = fixture(t);
  put(
    "docs/navigation/feature.md",
    "[Missing](missing.md)\n`src/commands/exampleCommand.ts`\n`tests:focused -- typo`\n`scope: wrong`\n"
  );
  assert.deepEqual(check(), [
    "docs/navigation/feature.md:1: Broken local link: missing.md",
    "docs/navigation/feature.md:2: Missing repository path: src/commands/exampleCommand.ts",
    "docs/navigation/feature.md:3: Unknown test scope: typo",
    "docs/navigation/feature.md:4: Unknown test scope: wrong",
  ]);
});

test("missing specialist guide and wrong or stale command mappings fail", (t) => {
  const { put, check } = fixture(t);
  put("docs/navigation/unlinked.md", "# New guide\n");
  put(
    "docs/navigation/commands.md",
    "| /example | WrongCommand | detail |\n| /stale | OldCommand | detail |\n"
  );
  assert.deepEqual(check(), [
    "docs/agent-navigation.md: missing specialist link: docs/navigation/unlinked.md",
    "docs/navigation/commands.md: /example must map to ExampleCommand (found WrongCommand)",
    "docs/navigation/commands.md: unregistered command /stale",
  ]);
});

test("external URLs, placeholders, symbols and fenced examples are ignored", (t) => {
  const { put, check } = fixture(t);
  put(
    "docs/navigation/feature.md",
    [
      "[External](https://example.invalid/no-network)",
      "`scope: <name>`",
      "`src/commands/ExampleCommand.ts#notChecked`",
      "~~~sh",
      "npm run tests:focused -- illustrative",
      "[not-a-link](nonexistent.md)",
      "~~~",
    ].join("\n")
  );
  assert.deepEqual(check(), []);
});

test("literal builder fallback and unresolvable registry entries", (t) => {
  const { root, put, check } = fixture(t);
  put(
    "src/commands/ExampleCommand.ts",
    'class Example {\n data = new SlashCommandBuilder().setName("example");\n name = this.data.name;\n}\n'
  );
  assert.deepEqual(check(), []);
  put(
    "src/commands/CommandHandler.ts",
    "class CommandHandler { loadCommands() { this.commands = [dynamic()]; } }"
  );
  assert.throws(
    () => registeredCommands(root),
    /Unsupported command registry entry/
  );
  assert.match(check()[0], /Unsupported command registry entry/);
});
