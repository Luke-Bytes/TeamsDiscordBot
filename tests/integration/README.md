# Live integration tests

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

A separate targeted selection, `TEAMS_IT_PARTITION=identity-maintenance npm run tests:integration`, runs the real transaction/index probe and the explicitly registered identity-maintenance regressions (raw UUID ownership, overlapping identity writers, correction, repair, and global refresh). It overlaps the core partition and is not a substitute for the complete integration suite. It uses the same isolation, schema, timeout, reporting and cleanup contract.

The two complementary partitions together execute all regular integration cases,
with the database probe repeated in separate isolated namespaces. Both must
pass to report complete partitioned coverage. The default command still runs
the entire suite in one namespace. Partitions are useful when the bounded
worker time limit cannot accommodate a full run; they cannot be combined with
the exploratory mode.

For bounded execution sessions, `TEAMS_IT_PARTITION=core TEAMS_IT_BATCH=1/6 npm run tests:integration` selects the first of six balanced contiguous batches of the core registry. Run every index (1 through 6) against the same checkout to cover that partition; `event-teams` supports the same interface. Each batch repeats the transaction/index probe, has a 180-second worker limit, and must independently confirm cleanup. Batches do not run the fixture-dependent query plan diagnostics. Use `TEAMS_IT_PARTITION=query-plans npm run tests:integration` to run the six exact registered fixture cases and the existing diagnostic queries together in a disposable namespace (180-second worker limit), or run unsplit core/full. The targeted diagnostics do not replace complete core coverage. Do not interpret one successful batch as a successful partition.

Install the project's dependencies and generate the Prisma client before running
the live suite (the normal build generates it). The launcher loads the local
`.env` and honours an existing environment variable. It uses
`TEST_DATABASE_URL` if non-empty, otherwise `DATABASE_URL`.

**Use only dedicated development/test Atlas infrastructure.** Do not point
either URL at production. The launcher cannot independently determine whether
a remote cluster is production. Do not paste credentials into commands or
test output.

## Live Discord integration

Run `npm run tests:discord` from the existing configured development checkout.
This is separate from the offline suite and requires no new credentials or
manual Discord setup. The launcher reuses the isolated MongoDB namespace
below, and the Discord worker verifies the enabled development guild, its
configured channel/role anchors, non-discoverable status, and authenticated
bot/application identity before mutation. It never starts the bot application.

The sequential cases exercise real announcement publication and recovery,
reactions, event team and side-room provisioning, permissions, feed edits,
message deletion, components, pagination, reports, CSV/image attachments and
persisted delivery IDs. Synthetic fixtures and controlled typed inputs are used
for human-only interactions; no human clicks, interaction tokens, user accounts,
DMs or voice moves are automated. The guest overwrite case uses the guild owner
(who already bypasses channel permissions) without changing member roles.

A unique temporary category, channels and roles are tracked by exact IDs. A
host-local exclusive lock prevents overlapping Discord runs. Ambiguous creation
is reconciled using the exact audit-log reason and bot executor, never by name.
The worker has a 240-second deadline and a 30-second termination grace period;
cleanup verifies resource absence and the parent independently verifies the
MongoDB namespace drop. Any assertion, interruption or unverified cleanup fails
the command. Credentials and raw API diagnostics are not printed.

After forced termination, host failure or network loss, cleanup cannot be
assumed. Inspect the reported resource IDs and exact creation audit reasons in
the verified development guild, and the reported isolated database namespace.
Do not delete by prefix. A retained lock must only be removed after confirming
no run is active and resolving outstanding resources; the lock is named
`teams-discord-<guildId>-<botId>.lock` in the OS temporary directory.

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
  guard rejects an incorrect worker URL. The backup URL is disabled. For the
  Mongo-only worker, the bot token is disabled and external HTTP(S), fetch and Node socket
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
  reuse it; do not indiscriminately drop all namespaces. A later successful
  run does not prove cleanup of a previous namespace. For the previously
  interrupted `teams_it_b3b3fa98de724f86adbf1f36` run, an authorised
  administrator must verify its ownership and absence or perform scoped
  cleanup on the dedicated test cluster; no automated recovery targets that
  older namespace. The final integration agent's identity-maintenance run
  `teams_it_1dcd50b10b0547db85d97151` passed all 10 cases and confirmed
  cleanup. Its subsequent event-teams run `teams_it_1386da79f7284cb88e15d039`
  was interrupted at the outer execution deadline after 11 individual passes;
  neither the final suite report nor cleanup was confirmed. An authorised
  administrator must also verify the latter namespace's absence or perform
  scoped cleanup. Do not count partial reports as successful partitions.
- Subsequent complete batched validation on 2026-12-14 passed core cases
  1-40 and event-team cases 1-13, with a verified drop after each successful
  run. Core used batches 1/6 through 6/6; event teams used 1/3, 2/3,
  5/6 and 11/13 through 13/13 (covering each case once in the successful
  reports). Query-plan and exploratory selections also passed with verified
  cleanup. An earlier parallel invocation of core 2/6, event-teams 2/3
  and core 3/6 lost its reports at the tool execution deadline; cleanup for
  those attempts cannot be confirmed from the available output. The later
  successful individual reruns do not prove cleanup of those attempts. The
  separately reported event-teams 3/3 timeout and initial 13/13 assertion
  failure both confirmed cleanup before their successful smaller reruns.
- Mongo driver preflight uses bounded selection, connection and socket
  timeouts. Schema setup has a 60s wall-clock limit; worker execution has a
  270s limit (180s for batches and the query-plan selection). The worker disconnects its Prisma clients and clears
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
