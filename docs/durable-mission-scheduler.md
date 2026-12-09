# Durable mission scheduler

The scheduler is the shared truth about who may run what, for how long, and how many times. It is not a queue: each queue keeps its own truth about what ran, and the scheduler ledger decides which queue gets the next slot and when a failed attempt may run again, so the policy cannot drift per queue.

`src/durable-scheduler.mjs` opens one SQLite ledger with a dedicated private path on the same host. The mode is locked to `local-rehearsal`; a foreign database, a symlinked path or a non-absolute path is refused. The store is plaintext and single-file: it has no independent trust anchor, so a writer with filesystem access can still forge a work item or an event.

Two rules make the ledger meaningful.

A lease is fenced. Every claim carries a monotonically increasing fence token. A worker that was paused past its lease and comes back cannot renew or settle, because the fence it holds is no longer the current one. Without this, a resurrected zombie could overwrite the work of the worker that legitimately took over.

A failure is classified, not guessed. `src/retry-policy.mjs` decides whether an error describes a failed attempt or a failed piece of work. A classified transient failure known to be safe to retry may be retried with jittered exponential backoff until the budget is spent. A governance denial, a receipt mismatch or an invalid plan is terminal: it goes straight to the dead-letter ledger and is never run again. The same policy module is imported by every durable worker surface, so "retryable" has exactly one meaning across the system.

An interrupted claim is never retried automatically. The worker may have done work before it died, so the runtime does not get to decide that the same reviewed work may be repeated. Such a claim is written off and stays visible in the dead-letter ledger. Expired leases are quarantined with `AMBIGUOUS_LEASE_EXPIRY`; the recovery event records `AMBIGUOUS_INTERRUPTION` and `automaticRetry: false`. Recovery is not evidence that the worker stopped.

The event log is append-only and hash chained. A trigger refuses any update or delete of a recorded event, and `verify()` recomputes the whole chain, failing closed at the first broken sequence number, broken payload digest or broken head. Verification proves internal consistency only: it does not attest that the events were produced by the parties they name.

The scheduler never widens authority. It admits work a queue has already marked approved under an existing review, and it never converts a refusal into a retry. When a queue refuses its own claim, the scheduler releases its claim without charging the attempt against the retry budget, because the work was never attempted.

## Operator surface

`src/mission-scheduler-cli.mjs` exposes only what an operator may read or repair: `status` for the work item counts and the due backlog, `events` for the hash-chained log, `dead-letters` for the work that was written off and why, `verify` to recompute the chain, `recover` to fence out claims whose lease expired, and `reconciliation` to list expired/ambiguous work and recorded recovery intents. The latter verifies the chain, does not consult inner adapters, and is not evidence that an inner receipt is valid or that execution stopped. It never admits work and never approves anything. The path comes from `ETERNYX_MISSION_SCHEDULER_PATH`.

The local release gate records a `durable-mission-scheduler-crash-and-retry` check. It proves that a stale claim is fenced out, that a transient failure is scheduled for a later attempt instead of being written off, that a terminal failure is dead-lettered with its reason, that the event chain verifies, and that the mission runner leaves a verifiable audit trail behind.

## Agent tool calls under the same ledger

`src/agent-mission-ledger.mjs` bridges the governed agent loop to the scheduler. Every tool call the model proposes and the sentinel authorizes becomes a work item in the shared ledger, claimed under a fence before the tool runs and settled afterwards. A denied proposal is never claimed, because work that was refused was never attempted.

The bridge does not change what the agent loop guarantees. The loop still never re-runs a call on the model's behalf: a classified transient failure becomes a durable scheduled attempt for a later run, not a second execution inside the same turn. The loop's refusals, receipts and turn record are unchanged; the ledger adds the fence, the classification and the dead-letter trail beside them.

The ledger path comes from `ETERNYX_AGENT_LEDGER_PATH`. Without it the agent loop keeps its in-process behaviour and the scheduler stays untouched.

## The hosted PostgreSQL candidate

`db/scheduler-candidate.sql` is a review-only candidate for the dedicated Agent project, in the same posture as the supervised runtime candidate. It creates the `eternyx_agent_scheduler` schema with the work item ledger, the append-only hash-chained event log and the functions that claim, renew, settle, release and recover work. It is not a Supabase CLI migration, it is not generated into `supabase/migrations/`, it is not deployed, and it has no policies or API grants: the schema is default deny and forced RLS, and every function is revoked from `anon`, `authenticated` and `service_role`.

Three properties live in the schema rather than only in the application code. A trigger refuses any update or delete of a recorded event, so the append-only guarantee is not a convention of the writer. The `fence` column is monotonic per work item and is advanced by the claim, so a stale holder is refused by the database. The `dead_letters` view is a view over the written-off work items, so the ledger and its reason can never disagree.

`db/scheduler-acceptance.sql` proves those semantics in a disposable PostgreSQL: the first claim takes fence one, a live lease is exclusive, a holder that does not own the claim can neither renew nor settle it, a released claim does not consume the retry budget, a transient failure waits for its backoff instead of being written off, a written-off work item is never run again, an expired lease is quarantined without replay, its previous holder is fenced out, and legacy expiry-pending rows require reconciliation, the event chain verifies, and a rewritten event is refused by the trigger. The acceptance runs inside a transaction that is rolled back, so the disposable database keeps nothing from it. CI runs both scripts in PostgreSQL 17.

The PostgreSQL canonical digest is not the ECMAScript `JSON.stringify` digest of the local rehearsal store, so the two digests are not interchangeable. The candidate is a candidate: it has not been applied to any hosted database, and hosted settings, real JWTs and account isolation remain unverified.

## What this does not close

The ledger is plaintext SQLite on one host, so tenant isolation is record keying inside one file rather than separate databases, and there is no independent trust anchor. There is no cross-host lease and no distributed lock: two processes on different machines can each hold a lease on the same work item, and the fence only orders claims inside one ledger file. The scheduler does not encrypt its store and implements no browser controls. It is a foundation for later adaptive persistence, not a hosted execution system.
