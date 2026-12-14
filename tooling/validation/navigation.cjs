const fs = require("node:fs");
const path = require("node:path");
const { scopes } = require("../../tests/test-scopes.js");

const router = "docs/agent-navigation.md";
const directory = "docs/navigation";
const index = directory + "/commands.md";
const registry = "src/commands/CommandHandler.ts";

// Check exact casing even on Windows, where existsSync accepts bad imports.
function exists(root, relative) {
  const parts = relative.split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    return false;
  let current = root;
  for (const part of parts) {
    if (!fs.existsSync(current) || !fs.statSync(current).isDirectory())
      return false;
    if (!fs.readdirSync(current).includes(part)) return false;
    current = path.join(current, part);
  }
  return fs.existsSync(current);
}

function read(root, file) {
  return fs.readFileSync(path.join(root, file), "utf8");
}

// Support the current static registry shape, not arbitrary TypeScript.
function registeredCommands(root) {
  const source = read(root, registry);
  const list = /this\.commands\s*=\s*\[([\s\S]*?)\];/.exec(source);
  if (!list)
    throw new Error(
      "Cannot locate loadCommands array; update navigation checker."
    );
  const entries = list[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries.length) throw new Error("Empty command registry.");
  return entries.flatMap((entry) => {
    const field = /^this\.(\w+)$/.exec(entry)?.[1];
    if (!field) throw new Error("Unsupported command registry entry: " + entry);
    const constructor = new RegExp(
      "\\b" + field + "\\s*=\\s*new\\s+(\\w+)\\("
    ).exec(source)?.[1];
    if (!constructor)
      throw new Error("Cannot resolve registered field: " + field);
    const imported = new RegExp(
      "import\\s+(?:" +
        constructor +
        "|\\{\\s*" +
        constructor +
        "\\s*\\})\\s+from\\s+[\"']([^\"']+)[\"']"
    ).exec(source)?.[1];
    if (!imported)
      throw new Error("Cannot resolve command import: " + constructor);
    const file = path.posix.join(
      path.posix.dirname(registry),
      imported.replace(/\.(?:js|ts)$/, "") + ".ts"
    );
    if (!exists(root, file)) throw new Error("Missing command source: " + file);
    const body = read(root, file);
    // The index is a slash-command index; native context menus have separate display names.
    if (
      /new\s+ContextMenuCommandBuilder\s*\(/.test(body) &&
      !/new\s+SlashCommandBuilder\s*\(/.test(body)
    )
      return [];
    const name =
      /^\s*(?:(?:public|readonly)\s+)*name(?:\s*:\s*string)?\s*=\s*["']([\w-]+)["']/m.exec(
        body
      )?.[1] ??
      /new\s+SlashCommandBuilder\(\)\s*\.setName\(\s*["']([\w-]+)["']\s*\)/.exec(
        body
      )?.[1];
    if (!name) throw new Error("Cannot resolve static slash name in " + file);
    return { name, handler: path.posix.basename(file, ".ts") };
  });
}

// Inline Markdown links and explicit reference definitions. Fenced examples
// are skipped; heading fragments and free-text symbols are not checked.
function links(line) {
  return [
    ...line.matchAll(
      /\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)|^\s*\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/g
    ),
  ].map((match) => match[1] ?? match[2] ?? match[3] ?? match[4]);
}

function checkNavigation(root, validScopes = scopes) {
  const errors = [];
  const guides = fs
    .readdirSync(path.join(root, directory))
    .filter((file) => file.endsWith(".md"))
    .sort()
    .map((file) => directory + "/" + file);
  const knownScopes = new Set(["all", ...Object.keys(validScopes)]);
  const routerLinks = new Set();
  for (const file of [router, ...guides]) {
    let fence;
    read(root, file)
      .split(/\r?\n/)
      .forEach((line, i) => {
        const fail = (message) =>
          errors.push(file + ":" + (i + 1) + ": " + message);
        const marker = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
        if (marker) {
          if (!fence) fence = marker;
          else if (marker[0] === fence[0] && marker.length >= fence.length)
            fence = undefined;
          return;
        }
        if (fence) return;
        for (const link of links(line)) {
          if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(link)) continue;
          let target;
          try {
            target = path.posix.join(
              path.posix.dirname(file),
              decodeURIComponent(link.split(/[?#]/)[0])
            );
          } catch {
            fail("Invalid encoded link: " + link);
            continue;
          }
          if (!exists(root, target)) fail("Broken local link: " + link);
          if (file === router) routerLinks.add(target);
        }
        for (const match of line.matchAll(/\x60([^\x60]+)\x60/g)) {
          const reference = match[1].split("#")[0];
          if (
            /^(?:src|tests|prisma|tooling|docs|\.github)\/[\w./-]+\.(?:ts|js|cjs|mjs|json|md|prisma|ya?ml)$/.test(
              reference
            ) &&
            !exists(root, reference)
          )
            fail("Missing repository path: " + reference);
        }
        for (const match of line.matchAll(
          /(?:scope:\s*|tests:focused\s+--\s+|run-tests\.js\s+--scope(?:=|\s+))([a-z][a-z0-9-]*)/g
        )) {
          if (!knownScopes.has(match[1]))
            fail("Unknown test scope: " + match[1]);
        }
        if (file === index && line.startsWith("**Validation:**")) {
          for (const match of line.matchAll(/=\s*\x60([a-z][a-z0-9-]*)\x60/g)) {
            if (!knownScopes.has(match[1]))
              fail("Unknown test scope: " + match[1]);
          }
        }
        if (
          file.endsWith("/development.md") ||
          file.endsWith("/event-registration-teams.md")
        ) {
          const column =
            /^\|\s*((?:\x60[a-z][a-z0-9-]*\x60(?:\s*\/\s*)?)+)/.exec(line)?.[1];
          for (const match of (column ?? "").matchAll(/\x60([^\x60]+)\x60/g)) {
            if (!knownScopes.has(match[1]))
              fail("Unknown test scope: " + match[1]);
          }
        }
      });
  }
  for (const guide of guides) {
    if (!routerLinks.has(guide))
      errors.push(router + ": missing specialist link: " + guide);
  }
  const rows = new Map();
  for (const match of read(root, index).matchAll(
    /^\|\s*\/([\w-]+)\s*\|\s*(\w+)\s*\|/gm
  )) {
    if (rows.has(match[1]))
      errors.push(index + ": duplicate command /" + match[1]);
    rows.set(match[1], match[2]);
  }
  try {
    for (const { name, handler } of registeredCommands(root)) {
      if (rows.get(name) !== handler)
        errors.push(
          index +
            ": /" +
            name +
            " must map to " +
            handler +
            " (found " +
            (rows.get(name) ?? "no row") +
            ")"
        );
      rows.delete(name);
    }
    for (const name of rows.keys())
      errors.push(index + ": unregistered command /" + name);
  } catch (error) {
    errors.push(registry + ": " + error.message);
  }
  return errors;
}

if (require.main === module) {
  const root = path.resolve(__dirname, "../..");
  const errors = checkNavigation(root);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(
      "Navigation checks passed (links, explicit paths/scopes, router and command index)."
    );
  }
}

module.exports = { checkNavigation, registeredCommands };
