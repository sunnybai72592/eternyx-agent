# Evidence-calibrated local mission scheduling

Ten connected improvements: strict adaptive policy; completed-observation selection; same-engine/same-task-count calibration; minimum-sample fallback; maximum observation plus explicit margin; non-decreasing forecast floor and safe saturation; stricter resource/deadline admission; optional effective-duration ordering with stable ties; telemetry-bound review digest and transactional stale-evidence denial; metadata-only CLI with separately reviewed dispatch.

Set ETERNYX_UNIFIED_QUEUE_PATH as for the existing unified queue. Prepare and approve missions separately. Then:

    node src/unified-mission-cli.mjs adaptive examples/adaptive-scheduling-policy.json
    node src/unified-mission-cli.mjs dispatch-adaptive examples/adaptive-scheduling-policy.json

The latter requires DISPATCH ADAPTIVE <scheduleHash> at a real terminal. The claim transaction recomputes the entire adaptive decision against journal-validated telemetry. A new observation or changed candidate snapshot/admission decision makes the review stale. Only an already-approved selected mission can execute. The same existing reviewed-schedule telemetry mode stores the adaptive digest, which is domain-separated by the adaptive schedule schema. No automatic activation or policy changes; ordinary FIFO and baseline reviewed scheduling remain available.

Calibration uses completed samples of the same engine and declared task count, with a minimum of two and at most 16 retained observations. It uses the observed maximum plus a user-chosen percentage margin and reserve, never reduces the original task-timer allowance, and never relaxes any baseline denial. An allowance above 300000 ms saturates at 300001 ms and cannot pass any valid forecast budget. The optional observed-duration ordering sorts by effective allowance, not a promise of speed. Sparse history falls back to the baseline. Failed, cancelled, interrupted and running observations are excluded from calibration but bound in the evidence fingerprint. Sample sizes are small and workloads of the same task count may differ; timing is a trusted-local observation, not an execution attestation, statistical performance guarantee or CPU limit. The existing one-claim and five-minute review bounds are unchanged. No fairness or optimality claim.

Ten tests authored: synthetic arithmetic boundary fixtures and real SQLite/worker journeys, restart, changed telemetry, exact authority, cross-mode replay denial, busy fence, deadline and separate CLI. No new schema migration, dependencies, hosted changes, production, paid infrastructure or automatic policy learning.
