# Reviewed resource-aware unified scheduling

Ten improvements to the local unified native/conditional queue:
1. Strict bounded scheduling policy.
2. Declared plan byte accounting.
3. Deterministic workload-unit accounting across all conditional alternatives.
4. Task timer allowance and configurable cleanup/publication reserve.
5. Admission limits with explicit per-candidate denial reasons.
6. Three deterministic orders: FIFO, earliest review deadline, smallest workload.
7. Remaining original approval-window admission.
8. Scope-bound schedule digest covering the entire approved candidate snapshot and selected mission.
9. Exact reviewed dispatch with fresh recomputation inside the existing exclusive claim transaction.
10. Metadata-only schedule preview and TTY-reviewed single dispatch CLI, with ten regression cases.

Set ETERNYX_UNIFIED_QUEUE_PATH as documented for the unified queue. After preparing and approving missions, run:

    node src/unified-mission-cli.mjs schedule examples/unified-scheduling-policy.json
    node src/unified-mission-cli.mjs dispatch examples/unified-scheduling-policy.json

The second command displays a fresh preview and requires DISPATCH <scheduleHash>. It runs only the selected, already-approved mission; it never approves a mission. A stale eligible set, policy, or admission decision fails closed. If no mission fits, approvals remain pending until cancellation, expiry or a different explicitly reviewed dispatch. A running claim blocks dispatch. The preview may persist expiry/clock bookkeeping but performs no computation or dispatch.

Work units are deterministic estimates, not measured CPU usage. The timer allowance is task count multiplied by the existing per-worker timeout plus reserve, deliberately counting all potential conditional tasks. It does not guarantee completion time, bound actual CPU or prevent event-loop/termination delays. All existing worker limits and deadline enforcement remain unchanged. Smallest-workload ordering can defer larger missions, and no fairness guarantee is made. Ordinary FIFO run --once and run --watch remain available and do not enforce this optional policy. No schema migration, new background service, hosted changes, dependencies, production or paid infrastructure. Trusted private local POSIX only; test with node --test test/unified-mission-scheduling.test.mjs.
