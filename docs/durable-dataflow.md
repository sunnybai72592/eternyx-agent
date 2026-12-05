# Durable native dataflow — Blueprint phases 02, 03, 04, 05, 13 and 15

A default-locked local library persists exact native dataflow reviews and full semantically verified results in a separate private SQLite database. An absolute path in an operator-owned private POSIX directory, a private single-link database file, a single actor/tenant label and fixed task timeout are required. Existing databases with another schema are rejected. At most 16 retained events; no deletion or automatic retention policy.

Prepare a fixed dataflow plan and inspect its review hash. Execute only with the exact approval command within the original five-minute window. The database commits a one-use running claim with owner PID before any worker starts. A separate connection cannot dispatch another mission while that claim is running. The underlying dataflow engine retains its bounded literal tools and verified scalar references. The wrapper rechecks the original deadline, exact plan, and every downstream input/receipt before persisting completion. Historical reads repeat plan compilation and semantic verification.

Pending reviews and terminal results survive reopening. A crashed owner leaves a running claim. The operator can explicitly mark it interrupted only with MARK_DEAD_OWNER_INTERRUPTED and a confirmed absent PID on the same trusted host/PID namespace. PID reuse or uncertain liveness denies recovery. Recovery never resumes or retries an interrupted event. Cancellation is pending-only. If final persistence fails, the claim may remain running and requires later reconciliation; no completion is inferred. Backwards clock movement fails closed. Original expiry is enforced at admission and completion, not a guarantee of instantaneous worker termination at expiry.

Trusted local plaintext SQLite only; no authentication, tamper-proof storage, external exactly-once guarantee, general code, automatic scheduler, or integration with the hosted Worker. Use synthetic non-sensitive inputs. No changes to staging, production or paid infrastructure. Run node --test test/durable-dataflow.test.mjs.

## Durable approved queue and background operator (schema v2)

A transaction adds an approval table to the existing private local v1 dataflow database, preserving review hashes and results. The previous direct execute API remains supported for unqueued reviews. Queue approval is an independent exact one-use action; it does not start execution or extend the original five-minute expiry. Dispatch atomically consumes a stored approval and commits the existing running claim. Old v1 binaries reject the v2 schema; do not mix versions. The new schema is local only, not a hosted database migration.

Use a fresh private 0700 directory outside the checkout and set ETERNYX_DATAFLOW_QUEUE_PATH to its absolute SQLite filename. Node 22 on trusted POSIX only. Example commands:

```sh
node src/dataflow-queue-cli.mjs submit examples/durable-dataflow-plan.json
node src/dataflow-queue-cli.mjs approve example-total
node src/dataflow-queue-cli.mjs run --once
node src/dataflow-queue-cli.mjs inspect example-total
```

Use run --watch in a separate terminal for browser-independent execution of newly approved work. It polls once a second when idle, dispatches the oldest approval first (submission order for ties), and stops after the current claim on SIGINT or SIGTERM. It starts no service and does not survive host shutdown. A competing active claim causes dispatch to fail closed rather than retry. List emits summaries without raw inputs or output values. Approval, cancellation and recovery commands require a real TTY and exact typed confirmation. Inspect displays full plaintext evidence. Cancel removes pending or approved authority, not a running claim. Recovery marks a dead owner interrupted without requeue. A new event and fresh approval are required to retry. No new dependencies, hosted changes or automatic scheduler activation.
