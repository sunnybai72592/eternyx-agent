# Durable conditional mission queue

Ten integrated improvements: independent database identity, persistent conditional reviews, separately persisted approvals, ordered one-use dispatch, durable selected/skipped decision evidence, pending cancellation, original deadline enforcement, dead-owner interruption recovery, anchored offline record consistency verification, and browser-independent operator CLI.

Shares the existing private SQLite queue transaction machinery without changing native dataflow database identity, schemas or receipt contracts. The conditional store uses a distinct application_id and versioned review/result schemas; native and conditional stores reject each other's databases. Existing native direct and queued execution remain unchanged. The conditional result is retained under the shared dataflowResult field. Completed records are reverified on every journal read, including all predicates, skipped dependencies and exclusive joins.

On trusted POSIX Node 22 create a private 0700 directory outside the checkout, set ETERNYX_CONDITIONAL_QUEUE_PATH to an absolute new SQLite filename, then run:

    node src/conditional-queue-cli.mjs submit examples/conditional-mission.json
    node src/conditional-queue-cli.mjs approve conditional-total
    node src/conditional-queue-cli.mjs run --once
    node src/conditional-queue-cli.mjs inspect conditional-total

Use run --watch for opt-in local background dispatch. No service installation or automatic restart. Approval, cancellation and recovery require a TTY. List provides counts of verified and skipped tasks without input values. Retain the review hash separately; verifyDurableConditionalRecord(record, scope, expectedReviewHash) checks consistency with that anchor, not identity, provenance or proof of execution. Running cancellation is not implemented; interrupted claims never automatically retry. Five-minute original review validity, 16 retained events, same-host PID namespace, plaintext private SQLite, synthetic inputs only. No deployed migration, hosted activation, arbitrary code, model calls, production or paid infrastructure. Ten focused regression tests exercise actual workers, persistence, separate CLI processes, both branches, tamper and recovery.
