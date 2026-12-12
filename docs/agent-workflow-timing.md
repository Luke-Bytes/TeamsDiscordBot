# Agent workflow timing

Measure before optimising. Keep timing data local and compare equivalent work on
the same machine, filesystem, Node version, dependency lock and source snapshot.

## Record command durations

From the repository root, use the dependency-free Node wrapper (Node 18+):

```sh
node tooling/performance/measure.cjs --phase format -- npm run check-format
node tooling/performance/measure.cjs --phase tests --scope all -- npm run tests -- --scope all
node tooling/performance/measure.cjs --phase build -- npm run build
```

The wrapper runs the supplied command without a shell, streams normal child
output, preserves failures and prints a structured timing record. It writes one
JSON file per invocation to ignored `.runtime/performance/` (or a directory
selected with `--output-dir`). Use `--help` for supported phase labels. On
Windows, `npm` resolves to the npm JavaScript CLI rather than a shell; if npm
was installed in a nonstandard location, invoke that CLI with `node` instead.
Shell builtins, pipelines and compound commands are not supported.

Each record includes its UTC start, phase, monotonic wall-clock duration in
milliseconds, exit code or termination signal, spawn failure status, optional
test scope and numeric passed/total counts when the existing test harness emits
a completion summary. Missing counts are null, not zero. A forced kill or
interrupted host can prevent a record from being written.

Use `--temperature cold`, `warm` or omit it for `unspecified`. These are
operator-supplied labels, not inferred cache hits. The recorder never saves raw
arguments, environment variables, paths to source files, subprocess output or
credentials. Use only public technical scope names, never player names, Discord
IDs or personal data. Child output remains visible in the invoking terminal;
do not run commands that print secrets or interact with live systems. Never
execute repository `scripts/` or start the bot for a benchmark.

## Capture the end-to-end workflow

The wrapper measures subprocess time, including process startup and waiting for
I/O, not total agent time. At the agent/host level, note UTC timestamps at each
transition, using a local note or the final report rather than logging prompts
or code. Example (illustrative, not observed):

| Phase                | Start (UTC) | End (UTC) | Wall time |
| -------------------- | ----------- | --------- | --------- |
| Inspection and plan  | 19:00:00    | 19:00:35  | 35 s      |
| Reasoning (if known) | 19:00:35    | 19:00:55  | 20 s      |
| Editing              | 19:00:55    | 19:01:20  | 25 s      |
| Validation           | 19:01:20    | 19:01:45  | 25 s      |
| Review and report    | 19:01:45    | 19:02:00  | 15 s      |
| Total                | 19:00:00    | 19:02:00  | 120 s     |

For finer detail, record separate inspection, reasoning, editing and validation
intervals where the host makes them observable. If they overlap, label the
overlap instead of double-counting. Associate validation timing records by UTC
start or use a distinct output directory for a benchmark session. Report actual
command durations, end-to-end elapsed time and the difference separately.
Do not call that difference model reasoning time: it also includes MCP
transport, queues, tool orchestration, editing, user interactions and other
unobserved delays. Only host-side timestamps can measure those intervals; this
utility does not instrument the model or DevSpace server.

## Repeatable benchmark procedure

1. Record the source revision and whether the checkout is dirty, operating
   system/filesystem, Node/npm versions and lockfile revision. Avoid recording
   personal paths or source contents. Ensure the checked code and dependencies
   are unchanged between comparisons.
2. Choose a unique session directory for timing records and cache files.
   Benchmark on a quiescent checkout or an independently provisioned disposable
   copy with its own dependencies, offline sample configuration and generated
   outputs. Do not create agent worktrees or alter a concurrent agent's files.
3. Run each pair at least three times where practical. Report individual
   durations, median, exit codes and test counts. Repeat cold runs with a fresh
   private cache path, and warm runs using the same path with no intervening
   code/configuration/dependency changes. These are tool-cache experiments,
   not operating-system page-cache experiments; do not flush system caches.
4. If the runner or build writes shared outputs, arrange exclusive access
   first or defer that benchmark. Never delete, reset or clean another agent's
   outputs or caches. Failed runs remain useful evidence, but compare passing
   runs separately.

### Full versus focused tests

```sh
node tooling/performance/measure.cjs --phase tests --scope all -- npm run tests -- --scope all
node tooling/performance/measure.cjs --phase tests --scope event-game -- node tests/run-tests.js --scope event-game
```

Verify that the runner reports the selected scope before recording a focused
result; a full-suite fallback is not a valid comparison. Test runs use private
bundle directories under `dist/tests/`; production builds and Prisma generation
still share output paths. Coordinate shared outputs and avoid changing source
or dependencies during a benchmark.
Use `npm run tests` for full offline coverage, including in CI. MongoDB
integration tests are a separate, opt-in workflow and not part of this benchmark.

### Cold versus warm typecheck and ESLint

These examples use the installed tool entrypoints directly, independently of
package-script cache defaults. Run in Bash from the repository root:

```sh
bench="$(mktemp -d)"
node tooling/performance/measure.cjs --output-dir "$bench" --phase typecheck --temperature cold -- node node_modules/typescript/bin/tsc --noEmit --incremental --tsBuildInfoFile "$bench/typecheck.tsbuildinfo"
node tooling/performance/measure.cjs --output-dir "$bench" --phase typecheck --temperature warm -- node node_modules/typescript/bin/tsc --noEmit --incremental --tsBuildInfoFile "$bench/typecheck.tsbuildinfo"
node tooling/performance/measure.cjs --output-dir "$bench" --phase lint --temperature cold -- node node_modules/eslint/bin/eslint.js . --cache --cache-strategy content --cache-location "$bench/eslint.cache"
node tooling/performance/measure.cjs --output-dir "$bench" --phase lint --temperature warm -- node node_modules/eslint/bin/eslint.js . --cache --cache-strategy content --cache-location "$bench/eslint.cache"
```

In PowerShell, initialise `$bench` with
`$bench = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())`
and `New-Item -ItemType Directory -Path $bench | Out-Null`; the subsequent
Node commands work unchanged. Keep the JSON records for comparison and remove
only the private temporary directory when no longer needed.

Ensure the Prisma client has already been generated for this snapshot before
typechecking. The examples measure incremental TypeScript and content-cached
ESLint, not a dependency installation or Prisma generation. For an uncached
control, use `tsc --noEmit --incremental false` and `eslint .` via the same
local entrypoints, without cache flags. Do not reuse these private cache files
after changing dependencies, tool configuration or Prisma schema.

### Changed-file versus full validation

Select a representative explicit list of changed source and test files after
inspecting Git status. Replace the example path below with the same list for
both tools. Include new files and exclude deleted files. Do not pass unrelated
concurrent modifications to autofix commands.

```sh
node tooling/performance/measure.cjs --phase changed-format -- node node_modules/prettier/bin/prettier.cjs --check src/main.ts
node tooling/performance/measure.cjs --phase format -- npm run check-format
node tooling/performance/measure.cjs --phase changed-lint -- node node_modules/eslint/bin/eslint.js src/main.ts
node tooling/performance/measure.cjs --phase lint -- node node_modules/eslint/bin/eslint.js .
```

Use read-only checks, identical tool configuration and no cache for this
comparison. Changed-file checks do not prove repository-wide correctness;
TypeScript still needs the project graph and CI still runs all checks.

### Production build

```sh
node tooling/performance/measure.cjs --phase build -- npm run build
```

This measures the production build contract, including Prisma generation.
Run with exclusive access to generated Prisma client and `dist/`, or in the
independent copy described above. Record whether dependencies/client are
already present; do not erase shared files to simulate a cold build. Never
invoke a production start/deploy script.

## CI and package-script integration

Windows CI installs the locked dependency tree once, caches only npm downloads,
uses the sample configuration, checks formatting and ESLint independently,
builds (including Prisma generation), performs a full uncached typecheck and
runs the full offline suite. It also runs the validation and timing utility unit tests. CI uses Node 22 because the locked sharp and rimraf packages require
newer Node versions than 18; the production bundle target is unchanged.
No shared generated dependency or validation cache is restored.

The recorder is invoked directly with `node tooling/performance/measure.cjs`; no additional package alias is required.
Keep `check-format`, `build` (including generation), and `tests` (full suite)
compatible with CI. The test runner must retain explicit `--scope all` as the
full suite. CI deliberately invokes ESLint and TypeScript directly
to avoid a formatting autofix or incremental-only gate. No focused scope or
benchmark is a substitute for comprehensive CI checks.

The consolidated required check is now `validate` under the CI - Windows
workflow. Repository administrators should review branch protection if it
requires any of the previous job names. This repository change does not alter
remote settings. Compare CI elapsed time and total runner minutes across
comparable runs; one runner avoids repeated setup, but sequential validation
can trade away the former jobs' parallel execution advantage.
