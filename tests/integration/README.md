# Real MongoDB integration tests

The normal test runner remains offline. Live MongoDB integration tests are
explicit opt-in and are not included in the fast or default validation pipeline.

| Command                                                    | Purpose                                                                                            |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `npm run tests`                                            | Offline unit and regression suite; no Atlas dependency.                                            |
| `npm run tests:integration`                                | Real MongoDB/Prisma integration suite and representative query plans.                              |
| `TEAMS_IT_PARTITION=core npm run tests:integration`        | All regular integration cases except the standalone team/draft-specific modules, plus query plans. |
| `TEAMS_IT_PARTITION=event-teams npm run tests:integration` | Standalone team, draft and team-Discord integration modules.                                       |
| `TEAMS_IT_EXPLORATORY=1 npm run tests:integration`         | Separate bounded seeded experiments and larger query plans (POSIX shell).                          |
| `npm run typecheck`                                        | TypeScript checks, including integration tests.                                                    |
| `npm run build`                                            | Generate the Prisma client and build the bot.                                                      |

The two explicit partitions together execute all regular integration cases,
with the database probe repeated in separate isolated namespaces. Both must
pass to report complete partitioned coverage. The default command still runs
the entire suite in one namespace. Partitions are useful when the bounded
worker time limit cannot accommodate a full run; they cannot be combined with
the exploratory mode.

Install the project's dependencies and generate the Prisma client before running
the live suite (the normal build generates it). The launcher loads the local
`.env` and honours an existing environment variable. It uses
`TEST_DATABASE_URL` if non-empty, otherwise `DATABASE_URL`.

**Use only dedicated development/test Atlas infrastructure.** Do not point
either URL at production. The launcher cannot independently determine whether
a remote cluster is production. Do not paste credentials into commands or
test output.

## Isolation and failure handling

- The launcher generates a new `teams_it_<24 random hex characters>` database
  name, preserves the resolved authentication database, and checks connectivity
  and that the generated namespace has no existing collections.
- All schema setup, Prisma clients, test fixtures and cleanup target only this
  namespace. No shared-database fallback exists. Credentials must permit
  creating collections/indexes and dropping the isolated database.
- Schema setup applies the real Prisma schema with `prisma db push
--skip-generate`; it does not force reset or accept data loss.
- The isolated URL is installed before application imports; an exact-target
  guard rejects an incorrect worker URL. The backup URL and bot token are
  disabled. The worker blocks external HTTP(S), fetch and Node socket
  connections, with deterministic Mojang responses and mocked Discord
  interactions at the external boundary. Prisma uses its native Mongo engine.
  The bot, its login and its maintenance loop are never started.
- Tests run serially within each isolated namespace, and concurrent suite runs
  use different namespaces. A failure stops the worker; the parent attempts
  cleanup even after assertions, timeouts and handled termination signals.
  The parent checks that the drop was acknowledged and the namespace is empty.
  Forced termination of the parent (e.g. SIGKILL or machine failure) or an outage
  during cleanup can leave a namespace behind. The printed name identifies it
  for manual inspection/removal by a database administrator. Later runs never
  reuse it; do not indiscriminately drop all namespaces.
- Mongo driver preflight uses bounded selection, connection and socket
  timeouts. Schema setup and worker execution have 60s and 270s wall-clock
  limits respectively. The worker disconnects its Prisma clients and clears
  the season timers on completion. Raw subprocess diagnostics are suppressed
  to prevent leaking URLs or other sensitive configuration. A zero worker
  exit status alone is not sufficient: the launcher requires the readiness
  report, distinct individual passing test reports and a matching final total.

Exit status:

- **0**: all tests completed and passed, cleanup verified.
- **1**: configuration/authentication/permission error, schema/transaction
  failure, assertion failure, timeout, interruption, or unverified cleanup.
- **2**: test database could not be reached during preflight (Atlas inactivity
  or startup may be responsible). No integration tests are counted as passing.

To exercise failure handling from a POSIX shell, without changing `.env`:

```sh
TEST_DATABASE_URL='mongodb://127.0.0.1:1/unreachable_test' npm run tests:integration
# Expected exit 2

TEAMS_IT_INJECT_FAILURE=1 npm run tests:integration
# Expected exit 1; leaves a synthetic record for the parent to remove.
```

The second command requires the dedicated test cluster to be reachable.
Neither command should change existing development records.

## Coverage and interpretation

The live suite exercises actual registration and punishment commands, player
identity and event services, match persistence/cleanup and correction,
leaderboard command/feed/Navi, season recap/Wrapped, titles, and season
lifecycle. Assertions inspect durable records and in-memory state as applicable.
Transaction rollback, uniqueness, missing/null fields, conditional writes,
versioned Discord work and concurrent in-process workflows are checked.
External responses and failures are controlled rather than sent to Discord,
Mojang or AI services.

A separate Prisma client verifies transaction visibility. Representative native
MongoDB query plans report scan/sort stages and examined documents/keys; they
are not production-scale timings and need not be identical to the commands
Prisma emits. Plan inspection may be unavailable on restricted Atlas tiers;
mandatory index checks still run.

Additional permanent regressions cover a real competing match transaction
with lost commit acknowledgement, an expiry extension and exact cutoff observed
by a separate Prisma client, successful Discord effects with failed database
acknowledgement, duplicate registration against a concurrently created blank
profile and interrupted statistics creation, a stale event capacity transaction
and interrupted successor outbox creation. The correction case additionally
verifies a rollback after real correction writes and rejects a stale preview
after an independent stats change. Identity overlap coverage pauses event
editing after verification, runs competing organiser identity changes, and
then attempts a stale game admission. Announcement recovery covers a successful
Discord send followed by a failed database acknowledgement, including distinct
outbox blocks from different seasons with identical content.

### Separately invoked experiments

The exploratory flag selects only the connectivity/transaction probe and
the experiments in `mongoExploratory.ts`; it does not rerun the permanent
cases or their fixture-dependent query plans. It uses the same guard, unique
namespace, schema, timeouts, report checks and cleanup. Keep this opt-in rather
than enabling it in default validation. The fixed seed is 20261127. Fixtures
exercise ranked and relaxed page boundaries (10, 11, 20, 21 and 512 entries),
including tied values and off-page ranks, and compare the command and Navi
against an independent sort. Native explain output includes server execution
time and examined keys/documents. The repeated two-client match experiments
force a stale transaction snapshot and check exact Elo/statistics for rated,
double-Elo and organiser-unrated matches. These are bounded experiments, not
production-scale benchmarks or proof of general multi-process support.

The leaderboard experiment also creates and drops candidate ranked and relaxed
compound ordering indexes inside its disposable namespace only. For a
512-entry season it compares first, middle and late pages against the seeded
reference ordering, checks ranked personal rank, and times two identical
production command requests per page before and after indexing. Native explain
reports include returned records, sort presence, examined keys/documents and
server time. These measurements distinguish query work from elapsed application
latency; they are not a recommendation to add indexes to the production schema.

The suite covers selected high-risk workflows, not every possible command,
scenario, recovery path or multi-process race. In particular, in-process locks
are not evidence of database-wide locking, and mocked Discord delivery cannot
provide exactly-once guarantees across MongoDB and Discord.
