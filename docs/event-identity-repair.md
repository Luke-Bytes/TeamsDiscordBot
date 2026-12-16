# Active event identity repair — operator runbook

**Release gate:** do not use this tool on the live event until the isolated MongoDB repair regression passes with confirmed cleanup, concurrent signup/identity work is integrated, and the final validation is reviewed. The relevant registered suite is `TEAMS_IT_PARTITION=identity-maintenance npm run tests:integration` on the authorised dedicated test cluster, not a maintenance script preview. Implementation agents must never execute this script (including preview). The commands below are for an authorised human operator only.

## Identity contract

Player ID and Discord snowflake identify the person; the linked Minecraft UUID identifies the account. Current IGN is a mutable verified display attribute. Active signup UUID/name fields are compatibility records, not a second account. Frozen match/availability/participation snapshots and withdrawn/finished signup history are not rewritten. Legacy names in minecraftAccounts do not prove UUID ownership. No automatic account transfer, merge or creation is allowed by this repair.

See the [authoritative identity contract](player-identity.md) for live writer ordering and exported entrypoints. Same-account refresh uses EventIdentityRefresh with conditional Player and signup updates in one transaction, preserving signup updatedAt. The repair uses the same persistence path without changing event revision, only under exclusive writer access. There is no durable unique UUID constraint across processes. Existing explicit organiser corrections are separate. The former account-change script is disabled; use the authorised organiser correction workflow. The existing global IGN refresh now uses the same verified persistence contract (see below).

## Preparation

1. Confirm the exact guild and active event IDs using approved administration tools. Check the configured environment with your database administrator; do not copy connection strings into tickets or shell arguments.
2. Review the current event, outstanding draft/role operations, and event-game recovery. Resolve CLOSING availability or uncertain SENDING deliveries first. Pause any other event transitions. The script checks these game states but cannot independently prove maintenance exclusivity or detect every external transition.
3. Arrange a maintenance window. Stop all bot instances and other identity/event database writers, including scripts and administrative integrations. Prevent restart until verification finishes. The process-local queue is not a cross-process lock; the maintenance flag is your explicit assertion, not proof.
4. Take an approved MongoDB backup/snapshot of the exact database under writer exclusion. Verify completion, access, scope and timestamp. Test restoration into a separate disposable database, verify relevant collection counts and representative event/player documents, and retain the backup reference securely. Never restore over the live database as a test.
5. Run from the repository root with the intended environment configured privately. In a POSIX shell use a private output directory and `umask 077`. Preview output contains account and signup evidence; restrict access and retention. No private answers are printed by the planner.

## Preview and review

```sh
npx tsx scripts/reconcile-event-identities.ts --identify-database
```

This prints a non-secret fingerprint of the configured MongoDB protocol, hosts, decoded database name and selected routing options. Both tools use the same MongoDB-aware parser (including replica-set seed lists and SRV URLs). Previously saved database fingerprints must be regenerated after this upgrade. It is not a connectivity or environment authenticity check. Independently confirm the database with the administrator. Set GUILD, EVENT and DB_FINGERPRINT to the exact reviewed values.

```sh
npx tsx scripts/reconcile-event-identities.ts --guild "$GUILD" --event "$EVENT" --database "$DB_FINGERPRINT" > repair-preview.json
```

Preview reads the database without writes/locks or Discord operations, but makes external Minecraft verification requests. It reports proposed changes, excluded historical applications, cross-event impacts and unresolved cases. Compare the reviewed target, entries, planned write counts, affected events and protected hash with the backup and administrative evidence. A different event UUID, invalid/missing canonical account, competing UUID claim, ambiguous verified name or unavailable provider is not automatically repaired. Duplicate current names are diagnostic, not proof of account ownership. Investigate manually; never assign accounts based on historical aliases. A proven prior authorised correction still needs explicit human review.

Save the exact preview and its fingerprint. If the environment, evidence, writer state or provider results change, make and review a new plan. Set PLAN_FINGERPRINT to the fingerprint field in the reviewed preview.

## Apply and verify

```sh
npx tsx scripts/reconcile-event-identities.ts --guild "$GUILD" --event "$EVENT" --database "$DB_FINGERPRINT" --apply --maintenance-confirmed --plan "$PLAN_FINGERPRINT" > repair-apply.log
npx tsx scripts/reconcile-event-identities.ts --guild "$GUILD" --event "$EVENT" --database "$DB_FINGERPRINT" --verify > repair-verify.json
```

Apply recomputes the plan and rejects a changed fingerprint before starting writes. Each repair is freshly reverified, conditional and separately transactional. Safe repairs may commit even when other entries are unresolved. An unavailable or changed observation or an unconfirmed transaction stops the remaining reviewed writes. The output distinguishes confirmed commits, unconfirmed transactions and changes not applied, and lists remaining discrepancies. A new reviewed plan is required to resume.

The protected hash compares complete event, guild state, signup, membership, team, draft and game records in the target and affected active events. It also compares the target applicants' Player records, excluding only planned current-name/history changes and the automatic Player updatedAt timestamp. The separate permittedChangesMatch result compares the exact expected Player history append and signup names, including signup UUIDs and edit timestamps, with independently reread evidence. An uncertain transaction may match either the full old or full new identity; this does not convert an unconfirmed transaction into a confirmed commit. Require both protectedUnchanged and permittedChangesMatch. The scope is not a whole-database checksum: stats, punishments, profiles, normal matches, unrelated players and events are outside the hashed scope. The shared maintenance persistence only issues conditional Player and active signup updates, with no Discord side effects. Verify independently checks current identities, ownership and remaining proposed writes. A successful verify alone does not prove historical invariants; retain the apply comparisons and original reviewed evidence as well.

Exit 0 means the requested operation completed (a preview may propose writes); 1 means fatal error or rejected plan; 2 means unresolved/incomplete repair, uncertain write, protected mismatch, or verification still requiring changes. Retain all output and exit statuses. Do not treat partial or unknown commit outcomes as success.

## Recovery and rollout

Keep writers excluded on failure. Inspect the saved evidence and current database via approved read-only administrative tooling. Obtain a new preview; already-correct identities do not need rewriting. Never blindly reuse the old plan or assume an unconfirmed commit failed. Resolve conflicts explicitly. If a repair needs reversal, use the backup and saved before/after evidence to design a narrowly scoped conditional reversal in a transaction, checking every current field against the committed values and refusing any intervening changes. There is no automated rollback. Do not use a whole-database restore for routine reversal.

After complete verification and release approval, deploy the validated bot through the normal human-operated rollout. Check current applications, team membership, locked rosters, existing announcement reactions, attendance and historical records. No repair action should replay announcements, recreate signups, alter roles or change match membership. Retain the protected reports according to the approved retention policy.

## Routine global IGN refresh

The existing `npm run update-db-igns` alias runs the separate global refresh, not the targeted retrospective repair. It scans Player records in ID-ordered batches of 100 and collects successful observations before writing, so duplicate case-insensitive verified names are not repaired in scan order. It retains compact observations and proposed identity snapshots for the second pass, not every full Player record. Apply re-verifies each proposed name and checks the shared persistence preconditions transactionally. It never links or changes UUIDs. A truly blank profile without active applications is skipped; incomplete legacy identity, malformed UUID/history, competing ownership, incompatible active signup UUIDs, ambiguous verified names, recovery blocks, stale evidence, provider unavailability and unconfirmed commits have distinct outcomes. Null reverse evidence is inconclusive, not proof of account deletion. Frozen and withdrawn/finished evidence stays unchanged.

Both maintenance tools use strict same-UUID verification and one logical provider lookup at a time, with a two-second pause after success and a ten-second pause after an inconclusive response. Provider retries and fallback can cause more than one HTTP request per lookup. The maintenance retry policy honours Retry-After up to 30 seconds; a longer cooldown or repeated HTTP 429 stops the run, rather than bypassing throttling with fallback or further players. These bounds are conservative operational pacing, not a guaranteed provider quota. Keep the maintenance window long enough for re-verification and independent review. Stop and re-preview after a cooldown; do not rerun in a tight loop.

Preview and database identification:

```sh
npm run update-db-igns -- --identify-database
npm run update-db-igns
npm run update-db-igns -- --database "$DB_FINGERPRINT" > global-preview.log
```

The default is a database-read-only preview with external provider requests. Apply is deliberately global; follow the same verified backup, private output and exclusive writer requirements above. Independently confirm the configured database and set DB_FINGERPRINT to the exact printed fingerprint.

```sh
npm run update-db-igns -- --apply --maintenance-confirmed --database "$DB_FINGERPRINT" > global-apply.log
npm run update-db-igns -- --database "$DB_FINGERPRINT" > global-verify.log
```

Apply obtains fresh evidence for each player and rechecks identity inside the transaction; unlike the targeted repair, it does not bind to a previously reviewed whole-event plan. It preserves signup edit timestamps and does not advance event revision in maintenance mode. It reports confirmed writes separately from unconfirmed outcomes. Repeat the target-bound preview after applying to verify remaining discrepancies and require zero proposed writes and zero incomplete outcomes. A new preview is also the safe resumption path. Exit 0 means completed (preview may propose changes); 1 means fatal error, invalid invocation or provider cooldown; 2 means one or more unresolved/unconfirmed identities. On any incomplete/failed run, preserve the per-player report and do not assume an unconfirmed write rolled back. Do not run concurrently with the bot or other writers, or before the shared persistence release gate is met.

## Explicit account correction

Only the authorised organiser workflow may correct the linked account: `/username update oldusername:<stored-current> newusername:<current>`. Verify the target and both account identities privately, then review the actor-bound confirmation before approving a different UUID. Active compatibility rows are updated atomically only when the existing ownership and game-state safety gates allow it. Withdrawn and frozen evidence stays unchanged. A mismatched legacy signup UUID, missing Player or competing historical claim requires explicit ownership investigation; maintenance cannot infer or authorise a replacement. The retired `scripts/change-user-account.ts` stub must be physically deleted by an authorised repository maintainer using a permitted file deletion operation; do not execute it or replace it with another unrestricted editor. No current package alias invokes the retired script.

## Implementation status and limits

Normal linked-name changes and eligible event-game reactions share the refresh persistence path. Current event roster reads use the batched canonical projection; incompatible or missing linked accounts are reported for organiser review, never silently replaced. Availability locking does not wait for the provider. Gateway reactions are verified immediately; a separate recovery sweep backfills exact announcement reactions every five minutes while scheduled games exist, with a fifteen-minute idle backoff when none exist. See [event-game identity reconciliation](navigation/event-games.md#current-identity-and-reconciliation) for limits and recovery. Provider failures do not remove reactions. Event signup and explicit organiser correction share this contract, including target-bound correction confirmation and active event safety gates. Frozen availability, game roster audit and actual participation retain their saved account and name evidence. The repair is deliberately conservative about conflicting signup UUIDs and does not add a unique ownership index. The retrospective repair release gate remains in force.
