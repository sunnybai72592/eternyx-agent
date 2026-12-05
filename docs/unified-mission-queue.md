# Unified native mission queue — ten integrated improvements

1. One opt-in local queue for native and conditional missions, using a new database identity.
2. Explicit kind selection and strict per-engine plan validation.
3. One review namespace; event reuse across different plans or kinds denied.
4. Durable exact approvals and shared approval-time FIFO.
5. One transactionally exclusive active claim across both mission types in this queue.
6. Engine-specific verified result handling and selected/skipped evidence.
7. Shared queued cancellation, running stop fencing and original review expiry.
8. Shared explicit crash recovery, no automatic retry.
9. Unified operator CLI, per-kind counts, capacity and metadata-only status.
10. Portable offline verification against a separately retained review hash.

This uses the existing durable queue transaction and supervision machinery. Both existing standalone database identities and receipt contracts remain unchanged. Create a fresh private 0700 directory outside the checkout on trusted POSIX Node 22, and set ETERNYX_UNIFIED_QUEUE_PATH to a new absolute SQLite filename. A submission JSON contains eventId, kind (native or conditional), and plan. The existing examples can be adapted by adding the explicit kind property.

    node src/unified-mission-cli.mjs submit examples/unified-native-mission.json
    node src/unified-mission-cli.mjs submit examples/unified-conditional-mission.json
    node src/unified-mission-cli.mjs approve unified-native
    node src/unified-mission-cli.mjs approve unified-conditional
    node src/unified-mission-cli.mjs run --watch

Use list, status, inspect <event>, cancel <event>, stop <event>, and recover <event> as appropriate. Mutating operator confirmations require a TTY; worker dispatch consumes already-persisted approvals. Stop requests are cooperative, not immediate termination. The queue holds 16 events and one active mission; the fixed workers retain the existing two-thread cap. This is one global claim within this database, not across independently running legacy queues or hosts. Existing queued jobs are not migrated; submit fresh reviewed jobs if needed. The worker is not installed as a service.

Completed record verification via verifyUnifiedMissionRecord(record, scope, expectedReviewHash) checks internal consistency and the externally retained hash, not execution attestation. Plaintext private local storage, synthetic inputs only. No hosted changes, production, paid infrastructure, arbitrary code, external actions or dependencies. Ten focused tests exercise both engines, restart, cross-kind exclusion, cancellation, invalid inputs, tampering, independent CLI subprocesses and crash recovery.
