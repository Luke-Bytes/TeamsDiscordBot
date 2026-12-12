# Development validation

Run commands from the repository root. These are local, non-deploying tools; none invokes the operational scripts.

| Command                               | Coverage                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `npm run lint`                        | Full ESLint, read-only.                                                                                 |
| `npm run check-format`                | Full Prettier check, read-only.                                                                         |
| `npm run lint:changed`                | One batched lint invocation for changed lintable files.                                                 |
| `npm run format:changed`              | Check changed files supported by Prettier.                                                              |
| `npm run check:changed`               | Changed-file lint and format checks plus complete incremental TypeScript checking.                      |
| `npm run tests:focused -- event-game` | One explicit offline test scope; not full coverage.                                                     |
| `npm run tests`                       | Complete offline suite.                                                                                 |
| `npm run tests:tooling`               | Validation helper regression tests.                                                                     |
| `npm run check`                       | Production build, typecheck, full lint and formatting checks, tooling tests and complete offline suite. |

For concurrent work, supply only your own paths, for example:

```sh
npm run check:changed -- src/util/Utils.ts tests/cases/example.test.ts
npm run format:changed -- --write src/util/Utils.ts
```

Without explicit paths, changed-file commands combine the staged and unstaged Git diffs and non-ignored untracked files. They validate the current working copy, not an isolated snapshot of staged content. Deleted paths are omitted; automatic lint expands to a full check when import targets or root lint configuration change. Automatic format checking expands when root formatting configuration changes. Explicit paths restrict lint/format to those paths; missing paths are errors. Typecheck always covers the complete project. Ignored/unsupported formats retain the underlying tools' ignore behavior. Formatting writes are opt-in (`--write`); never use the unscoped write command in a shared checkout unless you intend to format all changed files.

`npm run format` and `npm run lint:fix` remain explicit repository-wide mutating commands. `tests:fast` remains a legacy alias for the full offline suite and warns about the more precise `tests:focused` interface.

## Agent navigation

Run `node tooling/validation/navigation.cjs` and `node --test tooling/validation/navigation.test.cjs` after changes to the router, specialist guides or checker. CI runs these independently of the existing tooling tests; no bot imports, build, database or network access is required.

The checker validates local inline Markdown link destinations and reference definitions, exact repository-relative file paths in inline code (optionally followed by `#symbol`), literal focused-test invocations, `scope: <name>` markers and the explicit scope tables. Every Markdown guide directly under `docs/navigation/` must be linked from the router. The command table's plain `/name` rows must match the statically registered handler imports and command names. Group rows such as `/event (team)` are not separate commands. The checker uses the real scope registry; it does not execute test modules or prove that a named test is selected.

Use the checked formats when adding references. Relative path shorthand, heading fragments, free-text symbols, arbitrary Markdown constructs, subcommands, contexts, and behavioural claims require targeted source review. If the static command registry/builder shape changes, update the checker and its tests rather than bypassing coverage. A successful check is not proof that all guidance is accurate.

## Cache and builds

Incremental TypeScript uses native compiler build info under the existing ignored `node_modules/.cache/teams-validation` directory. The cache namespace includes the TypeScript config, package manifests, lockfile, installed npm lockfile (if present) and Prisma schema. TypeScript itself tracks source/declaration dependencies and compiler options. As before, typecheck uses the installed generated Prisma client; run generation after schema changes.

ESLint result caching is intentionally not enabled: an unchanged importer can become invalid when a different file is renamed or deleted, and the built-in per-file cache does not track that dependency. Batching explicit paths avoids paying the expensive plugin/configuration startup cost repeatedly.

- `npm run build` always regenerates Prisma then bundles, preserving the production behavior.
- `npm run prisma:generate` explicitly generates and verifies the default client against the schema using Prisma's own formatter on an ignored temporary copy. It records a fingerprint of schema, package/lockfile inputs, installed Prisma versions, platform and generated artifacts.
- `npm run build:dev` bundles only when the fingerprint is present and matches before and after bundling. Missing, changed or externally regenerated clients fail with an actionable instruction to regenerate. A new checkout/install requires generation once before using this fast path. No timestamps, database connections or speculative generation-skipping heuristics are used.

Build output remains `dist/main.js` and its source map. In a shared checkout, avoid simultaneous schema/dependency changes and generation/build operations; validation is not a snapshot of concurrent edits.
