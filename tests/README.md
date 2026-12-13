# Offline test runner

## Choose the narrowest relevant scope

```sh
node tests/run-tests.js --scope event-game
node tests/run-tests.js event-game
node tests/run-tests.js --list-scopes
node tests/run-tests.js --scope event-game --verbose
node tests/run-tests.js --scope event-game --watch
node tests/run-tests.js --scope event-game --watch-check
```

The package-script interface is `npm run tests:focused -- event-game`
(positional argument). `npm run tests` or `node tests/run-tests.js` runs
the complete offline suite. `--scope all` is equivalent to the default.
`NAVI_TEST_ONLY=1` remains a compatibility alias for `navi` when no
explicit scope is supplied.

| Scope                 | Coverage                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `event-game`          | Event match scheduling, sides, availability, results and command routing                                    |
| `event-registration`  | Event signups, forms, roster, reserves, admission, promotion, withdrawal and reconciliation                 |
| `event-teams`         | Team assignment, transactions, provisioning, roster presentation and reconciliation                         |
| `event-drafting`      | Draft rules, service, presentation, channel ownership and team provisioning                                 |
| `navi`                | AI answers, providers, prompts, knowledge, rankings, history and ask/mention interactions                   |
| `player-registration` | Player registration, identity, Minecraft lookup, account and role cleanup                                   |
| `announcements`       | Normal/event/season announcements, scheduling, map voting and game requests                                 |
| `game-lifecycle`      | Normal game transitions, team generation, captain/class/MVP flows, shutdown and lifecycle races             |
| `recovery`            | Active-game snapshots, real-process recovery, Discord recovery, atomic persistence and event reconciliation |
| `commands`            | Command registration, option size limits, dispatch, visibility, help and audit logging                      |
| `runner`              | Runner integrity, selection, output modes, isolated lanes and virtual timers                                |
| `all`                 | Complete ordered offline suite, including cross-domain regression tests                                     |

Scopes overlap intentionally. They are **not** a partition or a substitute for
the full suite when a change crosses domains. Unknown scopes, missing scope
arguments, and scopes with no selected modules or registered tests fail with a
nonzero exit code. Default output omits individual passing-test lines; errors,
application logs, pass counts, build/execution timings and the ten slowest
tests (100ms or longer) remain visible. Use `--verbose` for every test name.

## Regression coverage policy

The routine suite protects existing behaviour rather than repeating feature acceptance exercises. Regression describes the purpose of a test, not its level: a focused unit test or a representative mocked end-to-end workflow can both be valuable regressions.

- Keep observable user outcomes, state transitions, permission boundaries, persistence and recovery guarantees, concurrency invariants, and distinct past bug reproductions.
- Consolidate equivalent cases into one scenario or a small data-driven matrix. Remove unconditional-pass checks, tests that replace the code under test, redundant assertions, and checks of incidental copy or implementation details unless they protect a documented contract.
- Keep representative cross-component workflows where isolated tests cannot detect integration regressions. Do not duplicate every feature acceptance case at every layer.
- Use the separate MongoDB integration runner for real database behaviour and the separate temporary/stress suites for extended exploratory scenarios. Mocked regression passes do not establish live Discord system correctness.
- For lower-risk established features, retain representative outcomes rather than exhaustive acceptance matrices: detailed cosmetic formatting, scoring preferences, individual knowledge-catalog entries, and historical configuration defaults can be checked when the relevant feature changes.
- Before removing coverage, identify the retained contract check or document the lower-risk acceptance detail being retired. Do not remove a unique safety check simply because the feature has shipped.
- New permanent regression cases should have a clear failure they detect that the existing suite would miss. Prefer extending an existing workflow or invariant check over creating another test for every option, message, or helper.

## Adding coverage

`run.ts` is the authoritative ordered full-suite entry. Register each new test
module there with a standalone side-effect import; ensure its basename matches
the relevant selectors in `test-scopes.js`. The runner selects imports before
esbuild resolves them, not after tests register. Both offline bootstrap imports
are preserved. Shared offline fixtures belong in the framework, not in a test
module whose import another scope may omit. Do not add external service access.

## Watch mode and isolation

`node tests/run-tests.js --watch` (or `npm run tests:watch`) uses an
incremental esbuild context. Add `--scope NAME` to restrict its graph.
Bundled source/test changes, reviewed AI Markdown files and config.json trigger
a fresh test process. While a run is active, only the latest successful build
is queued. Restart watch after modifying the runner or scope registry.
`--watch-check` measures cold and warm builds in the same context and runs
the latest build once. Stop watch with Ctrl+C.

All CLI runs use immutable, private bundle directories under the ignored
`dist/tests` directory, removed after completion. The real-process recovery
worker is prebuilt only for scopes that include its tests. No runner shares a
live bundle with another invocation. The normal suite is sequential except for
explicitly isolated child-process recovery lanes (at most three concurrently).
Ordered restart steps remain in the same lane. Do not register tests with
shared mocks, global timers, environment changes or application singleton
mutations in an isolated group. Use virtual timers for mocked deadlines and
backoff, not real process/network deadlines. The five-second per-test watchdog
remains real and stops scheduling after a timeout.

## Historical entries

`navi-only.ts` delegates to the canonical Navi scope. The dated review
entry points retain their historical combinations; their regression modules
already registered by `run.ts` stay in the full suite. The independent stress
and scenario suites under `temporary/` contain additional coverage and remain
separate; see their README. Do not delete them simply because they are named
temporary.

The real MongoDB integration suite is separate (`npm run tests:integration`);
see integration/README.md for its disposable database safeguards.
