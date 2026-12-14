# Active event identity repair — operator runbook

**Release gate:** do not use this tool on the live event until the isolated MongoDB repair regression passes, concurrent signup/identity work is integrated, and the final validation is reviewed. Implementation agents must never execute this script (including preview). The commands below are for an authorised human operator only.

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

This prints a non-secret fingerprint of the configured URL protocol, host and database path; it is not a connectivity or environment authenticity check. Independently confirm the database with the administrator. Set GUILD, EVENT and DB_FINGERPRINT to the exact reviewed values.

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

Apply recomputes the plan and rejects a changed fingerprint before starting writes. Each repair is conditional and separately transactional. Safe repairs may commit even when other entries are unresolved. The output contains per-player outcomes, protected-record comparison and remaining discrepancies. Verify independently checks current identities, ownership and remaining proposed writes. A successful verify alone does not prove historical invariants; compare the apply protectedUnchanged result and original reviewed evidence as well.

Exit 0 means the requested operation completed (a preview may propose writes); 1 means fatal error or rejected plan; 2 means unresolved/incomplete repair, uncertain write, protected mismatch, or verification still requiring changes. Retain all output and exit statuses. Do not treat partial or unknown commit outcomes as success.

## Recovery and rollout

Keep writers excluded on failure. Inspect the saved evidence and current database via approved read-only administrative tooling. Obtain a new preview; already-correct identities do not need rewriting. Never blindly reuse the old plan or assume an unconfirmed commit failed. Resolve conflicts explicitly. If a repair needs reversal, use the backup and saved before/after evidence to design a narrowly scoped conditional reversal in a transaction, checking every current field against the committed values and refusing any intervening changes. There is no automated rollback. Do not use a whole-database restore for routine reversal.

After complete verification and release approval, deploy the validated bot through the normal human-operated rollout. Check current applications, team membership, locked rosters, existing announcement reactions, attendance and historical records. No repair action should replay announcements, recreate signups, alter roles or change match membership. Retain the protected reports according to the approved retention policy.

## Routine global IGN refresh

The existing `npm run update-db-igns` alias runs the separate global refresh, not the targeted retrospective repair. It checks all Player records in batches of 100, verifies existing UUIDs sequentially with a 500 ms pause between provider calls, and reports proposed Player and active signup changes. It never links or changes UUIDs. Blank unlinked profiles are skipped; malformed identity, ownership conflicts, incompatible active signup UUIDs, recovery states and unavailable providers are reported for review. Frozen and withdrawn/finished evidence stays unchanged.

Preview and database identification:

```sh
npm run update-db-igns -- --identify-database
npm run update-db-igns
```

The default is a database-read-only preview with external provider requests. Apply is deliberately global; follow the same verified backup, private output and exclusive writer requirements above. Independently confirm the configured database and set DB_FINGERPRINT to the exact printed fingerprint.

```sh
npm run update-db-igns -- --apply --maintenance-confirmed --database "$DB_FINGERPRINT"
```

Apply obtains fresh evidence for each player and rechecks identity inside the transaction; unlike the targeted repair, it does not bind to a previously reviewed whole-event plan. It preserves signup edit timestamps and does not advance event revision in maintenance mode. It reports confirmed writes separately from unconfirmed outcomes. Repeat the preview after applying to verify remaining discrepancies. Exit 0 means completed (preview may propose changes); 1 means fatal error or invalid invocation; 2 means one or more unresolved/unconfirmed identities. Do not run concurrently with the bot or other writers, or before the shared persistence release gate is met.

## Implementation status and limits

Normal linked-name changes and eligible event-game reactions now share the refresh persistence path; pre-lock reconciliation is bounded to twelve reacting players per invocation. Ordinary displays do not call the provider. The reaction refresh is best-effort with four concurrent lookups, per-user coalescing, a one-minute throttle and bounded recent tracking. Failures do not remove reactions. Event signup and explicit organiser correction share this contract, including target-bound correction confirmation and active event safety gates. Not every event display consumes canonical identity directly; that consumer integration is separate. The repair is deliberately conservative about conflicting signup UUIDs and does not add a unique ownership index. Do not interpret this implementation as full universal identity consolidation yet.
