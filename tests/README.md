# Offline test runner

- `npm run tests` (or `npm run tests:fast`): fresh, complete offline suite.
- `npm run tests:navi`: focused Navi suite; not a replacement for the full suite.
- `npm run tests:watch`: incremental esbuild watch mode for development. Changes to bundled source/test dependencies, reviewed AI Markdown files and config.json trigger a fresh test process. While one run is active, only the newest successful build is queued. Stop with Ctrl+C.
- `node tests/run-tests.js --watch-check`: build twice in one esbuild context, report cold/warm build durations, and run the latest build once. Useful for benchmarking incremental compilation.

Watch mode builds the recovery worker with the test entry and keeps immutable per-run bundles under the ignored dist/tests directory. Each completed run removes its own temporary bundle directory. It does not retain test state between runs.

The normal suite is sequential except for explicitly isolated child-process recovery lanes (at most three lanes concurrently). Ordered restart steps remain in the same lane. Do not register tests with shared mocks, global timers, environment changes or application singleton mutations in an isolated group.

Use virtual timers for fully mocked timeout/backoff tests, not real process or network deadlines. The runner's watchdog remains real. Test summaries report the count and the ten slowest tests.

The real MongoDB integration suite is separate (`npm run tests:integration`); see integration/README.md for its disposable database safeguards.
