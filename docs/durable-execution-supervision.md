# Durable execution supervision — ten integrated improvements

1. Additive transactional v3 local schema migration preserving v1/v2 mission records and approvals.
2. Exact STOP review-hash authorization for running native and conditional missions.
3. Durable request bound to the active claim and review, not merely an event ID.
4. Idempotent requests and persistent request timestamps visible after reopening.
5. Cooperative 25 ms polling by the executing owner, using the existing worker cancellation mechanism.
6. Exclusive claim retained until worker cleanup; no next dispatch while the claim remains running.
7. Transactional completion fence discards results if a cancellation request was committed first.
8. Crash recovery distinguishes requested cancellation from confirmed terminal cancellation, and never retries.
9. Both operator CLIs expose a TTY-only stop command, plus pending-stop metadata in inspection/list.
10. Ten regression tests for migration, actual worker missions in both modes, malformed requests, replay, recovery, tamper and executable denial.

Use the existing private local native or conditional queue, and in a separate terminal run its CLI with stop <event>. Inspect the exact review and enter STOP <reviewHash>. A successful request still reports running and stopRequestedAt, not a guarantee that execution stopped. The owner requests cancellation of its active worker graph and waits for its normal cleanup; if a request races with completion, the SQLite commit order determines the outcome. A committed cancellation takes precedence over result persistence, including after expiry. No partial results are retained. If the owner crashes, explicit absent-PID recovery marks interrupted even when a stop was requested. No retry, arbitrary signals, or forced killing another process. A journal integrity or supervision error fails closed; a failed final transaction may leave a running claim requiring explicit reconciliation.

This is a cooperative local mechanism, not a hard real-time stop guarantee. Polling may be delayed by event-loop stalls or SQLite contention. Trusted single host/PID namespace, private plaintext POSIX SQLite, synthetic data only. Older binaries reject v3; do not mix versions. No hosted migration, scheduler changes, production, paid infrastructure, external tools or new dependencies. Existing pending cancel remains unchanged. Run node --test test/durable-execution-supervision.test.mjs.
