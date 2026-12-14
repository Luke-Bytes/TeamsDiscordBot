# TeamsDiscordBot — agent instructions

Node.js 18+, strict TypeScript, Discord.js v14, esbuild, Prisma/MongoDB.
Entry: `src/main.ts` → `src/TeamsBot.ts`. Read the [central agent router](docs/agent-navigation.md), then only the relevant specialist guide or sections. Use its exact paths and symbols for targeted inspection; source, schema and tests are authoritative.

## Mandatory safeguards

- Never execute anything in `scripts/`, directly or through npm aliases. Do not start the bot, register live Discord commands, deploy, run PM2, change existing remote data or operate external systems without explicit authorisation. Read package script bodies before running unfamiliar commands.
- Never reset, clean, stage, commit, create worktrees or discard unrelated changes in the shared checkout. Never expose tokens, DB URLs, private user data or credentials in output/logs. Use sample configuration, not secret values.
- Keep offline tests deterministic and network-free. Real MongoDB integration is authorised via `npm run tests:integration` on the checkout's dedicated test cluster only. Use the runner's unique temporary namespace and verified cleanup; never run manual DB writes/schema pushes against existing collections. See `tests/integration/README.md`. Do not override its safety guards; stop if the target is uncertain. No separate TEST_DATABASE_URL is required for the authorised checkout.
- Preserve standalone events' independence from normal games, seasons and Elo. Use existing Prisma client, service transactions, identity checks, revision/ownership controls, recovery gates and idempotent side effects; do not bypass them to simplify a command. Preserve normal lifecycle and persistence invariants.
- Use `PermissionsUtil`, command context checks, and server-side ownership/authorisation for interactions (including autocomplete, buttons and modals). Preserve private/public response boundaries. Escape user-visible identifiers, prevent unintended mentions, and keep sensitive diagnostics private.
- Register commands via `CommandHandler` and implement `CommandInterface`. Preserve dev guild vs global registration behaviour; run the command-size regression when changing builders/descriptions/options. Discord aggregate limit is 8,000 characters per command; the existing guard warns at 7,000.
- Keep changes scoped and respect existing module boundaries and size constraints. Prefer thin commands delegating to existing services; do not enlarge already oversized modules unnecessarily. Keep strict typing, portable case-consistent imports and existing style; no broad suppressions or unrelated refactors.

## Required workflow

1. Open the DevSpace checkout once; reuse the workspace ID. Read this file once (the workspace response may already contain it), applicable nested instructions and initial `git status --short`.
2. Choose a risk level below. Use the navigation guide to jump to relevant entry points, service and tests. Batch independent read-only inspections; prefer targeted `rg` searches and bounded reads over broad recursive dumps. Trace actual behaviour, not just filenames or historical docs.
3. Implement straightforward requests directly; do not create a separate planning phase or ask permission to fix ordinary in-scope defects. Add/adjust regression coverage where behaviour changes. Reuse utilities; avoid speculative abstractions or unrelated cleanup.
4. Validate proportionately. Inspect failures, distinguish baseline/concurrent failures from regressions using evidence, and fix in-scope regressions. Do not repeatedly rerun successful checks unless an intervening change or dependency invalidates them. Do not report skipped checks as passes.
5. Inspect the final scoped diff and Git status (including new files). Stop once behaviour and relevant validation are sufficient. Report changes, actual commands/results, skipped checks, unrelated failures/blockers and assumptions. No deployment or commits.

### Risk levels

| Level         | Use for                                                                                                                             | Minimum workflow                                                                                                                                                                                                                                  |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fast          | Isolated wording, presentation, command descriptions, small UI or truly local low-risk fixes                                        | Read relevant implementation/tests; edit; run focused regression or applicable formatting/lint checks; inspect diff. Command builder edits also need command-size coverage. No routine full build, repository-wide formatting or integration run. |
| Standard      | Command options, ordinary functionality, multi-file bug fixes                                                                       | Trace affected subsystem; implement regression coverage; run focused tests plus applicable typecheck/lint and broader affected scopes. Escalate when shared infrastructure or invariants are affected.                                            |
| Comprehensive | Persistence/schema, concurrency, permissions/privacy, recovery, Elo, identity safety, shared lifecycle or cross-system architecture | Trace state transitions, failure paths and callers; verify invariants; run full offline tests, typecheck and build; run authorised isolated integration tests when applicable, plus relevant lint/format checks.                                  |

Risk follows impact, not diff size. Escalate for mutations of durable data, race/retry behaviour, identity binding, permission or privacy boundaries, shared Discord routing, cross-system ownership, or ambiguous side effects. If a supposedly local change affects these contracts, use the comprehensive path. A pure presentation change in a risky subsystem may remain fast only if it cannot change these behaviours.

## Validation commands

Inspect `package.json` and the runner's supported scopes before using an interface; don't assume documentation implies implementation.

| Command                            | Purpose                                                             |
| ---------------------------------- | ------------------------------------------------------------------- |
| `npm run tests:focused -- <scope>` | Focused offline tests; select a registered scope                    |
| `npm run lint:changed`             | Changed-file lint; optional explicit file paths                     |
| `npm run format:changed`           | Changed-file formatting check; writes only with explicit `--write`  |
| `npm run check:changed`            | Changed-file lint/format plus full incremental typecheck            |
| `npm run tests`                    | Full offline suite                                                  |
| `npm run typecheck`                | TypeScript check                                                    |
| `npm run build`                    | Prisma generation and bot bundle                                    |
| `npm run check-format`             | Non-mutating full formatting check                                  |
| `npm run tests:integration`        | Authorised isolated MongoDB suite, not routine fast-path validation |

`lint` is non-mutating; `npm run check` is comprehensive, including tooling tests. Changed-file commands accept explicit paths after `--`; prefer owned paths in parallel work. Git-based selection can widen lint/format for configuration changes and removed imports. `tests:navi` is focused; `tests:fast` remains a legacy full-suite alias. Formatting/autofix are explicit opt-in, restricted to owned files. `build:dev` verifies generated Prisma freshness before and after bundling; use full `build` when schema/dependencies require regeneration. See [validation tooling](tooling/validation/README.md) and [performance measurement](docs/agent-workflow-timing.md).

## Parallel checkout rules

- Agree exclusive ownership of files before editing; coordinate shared interfaces (schema, package scripts, test entry points, shared helpers) with their owner. If a required change overlaps another agent, hand off the smallest required change rather than editing over them.
- Recheck owned paths before writing; use precise edits, preserve others' concurrent modifications and don't stage anything. Unexpected overlap requires coordination, not reverting another agent's work.
- Changed-file scripts may include other agents' files; inspect their selection and mutation behaviour. Never run a broad writer over the shared checkout. Report unrelated failing paths without taking ownership of them.
- Coordinate generated Prisma clients, dist bundles, build/test outputs, caches and other shared artifacts; avoid concurrent writers or readers of partially regenerated artifacts. Use isolated output paths only when supported; do not create worktrees. If safe comprehensive validation is temporarily blocked, report the limitation rather than claim success.
- Scope final diff inspection to owned files, and inspect overall status to identify concurrent changes.

## Mandatory Discord presentation

- Before adding or changing user-facing copy, inspect the closest existing embed or formatter and follow [the Discord presentation guide](docs/discord-presentation.md). Reuse relevant builders; prefer embeds for structured or significant output and plain text for short acknowledgements/errors.
- Use natural, consistent terminology, clear hierarchy and meaningful colours; omit irrelevant or empty fields. Keep internal IDs, raw states, audit details and ISO timestamps out of routine responses; use explicit authorised diagnostic views when needed.
- Preserve mention safety, privacy, Discord limits, pagination, recovery markers and truthful partial-failure reporting. Test representative rendered payloads and state-dependent output with the feature. Poor presentation is incomplete implementation, not optional polish.

## Mandatory Discord interaction design

Read [Discord interaction design](docs/discord-interaction-design.md) before implementing a user workflow. Consider all of the following:

- Is the feature discoverable, can an unfamiliar user complete the ordinary workflow, and does each message expose its natural next action?
- Does the bot already know the requested information? Would a selector prevent ambiguity or a modal improve editing?
- Can existing interaction infrastructure and authoritative feature operations be reused? Do experienced users retain efficient slash shortcuts?
- Can users recover after expiry or interruption? Are partial failures reported accurately?
- Are permissions, ownership and current state revalidated? Is the journey polished on desktop and mobile?

These are design checks, not a requirement to add controls everywhere. Reuse existing operations and validate complete workflows proportionately, including stale controls, privacy, permissions and failure paths.

## Development guidance

- Prefer existing helpers in `src/util/`: `DiscordUtil` for responses/roles/voice, `Channels` for configured channels, `PrismaUtils` and identity services for player lookups, `Utils` for formatting/escaping. Use `Logger` for actionable, secret-free diagnostics.
- Use `DiscordUtil.replyWithMessage` / `withResponse` instead of deprecated reply-option `fetchReply`; use `MessageFlags.Ephemeral` instead of deprecated reply-option `ephemeral`. Keep cleanup idempotent and distinguish expected Discord failures from unexpected ones.
- Prefer explicit types, small single-purpose functions, existing naming and formatting; constrain any unavoidable `any`. Follow configured import/lint rules, remove unused values or use the configured underscore convention, and explain deliberately ignored errors.
- Use the offline mocks in `tests/framework` (including FakeGuild and interaction factories). Register ordinary offline tests in `tests/run.ts` and appropriate `tests/test-scopes.js` selectors; a test file that never runs is not coverage. Update HelpTopics and explicitly approved Navi knowledge when a public entry point or user journey changes.
- For user-facing behaviour consult `README.md`, `WIKI.md` and relevant subsystem docs, but verify against code. Update affected navigation routes when implementation locations, command routing, state ownership, test scopes or important contracts change; run the offline navigation checker.
