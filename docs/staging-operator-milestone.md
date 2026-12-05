# Mission Control operator milestone

These ten improvements apply to the private staging interface. They do not change server-side execution, scope, approval, storage, or scheduler policy.

1. **Staging mode:** Distinguishes sign-in-only, active execution, read-only receipts, and unverified status.
2. **Lifecycle labels:** Separates awaiting review, queued, running, completed, cancelled, expired and interrupted.
3. **Structured review:** Shows task order, dependency names and exact input values before approval.
4. **Approval countdown:** Shows time left and locks the local approval controls on expiry; the server remains authoritative.
5. **Exact command copying:** Copies only on a user click. It never fills the field or approves a job.
6. **Cancellation confirmation:** Requires a second click tied to the selected job, with the safe option focused first.
7. **Freshness:** Displays the last successfully verified refresh so already-rendered status isn't confused with a new check.
8. **Session and connection recovery:** Clears retained job data and authorization input on an unverified response; a successful refresh is required to resume actions.
9. **Actionable errors:** Replaces raw service errors with messages that explain what to do next.
10. **Bounded polling:** Uses 5–15 second intervals only for queued or running jobs, stopping when the page is hidden or status is terminal.

Validation: run `node --test test/private-staging-operator.test.mjs test/private-staging-worker.test.mjs`. The operator test exercises the served JavaScript against actual Worker routes and disposable SQLite with simulated browser controls. A hosted mobile review remains separate. No live deployment, database change, or scheduler activation is required.
