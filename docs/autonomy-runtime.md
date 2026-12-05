# Delegation runtime (L3) — Blueprint phases 03, 13 and 14

`src/autonomy-runtime.mjs` implements the first level of the blueprint at which the agent drives several instances of itself. L0 to L2 describe one operator driving the agent; L3 and above describe delegation, and delegation needs a different safety argument from a single process executing a mission.

The delegated worker is not a principal. `src/autonomy-worker.mjs` receives a reviewed task list and nothing else: no identity, no ledger, no audit chain, no network, no filesystem, no credential and no authority of its own. It runs in a worker thread with an empty environment and hard memory and stack limits. It cannot widen its own scope because it has no scope to widen.

Every receipt is re-verified by the parent. `verifyLocalReceipt` is applied to each returned receipt against the exact task that produced it, and a mismatch fails the part rather than being recorded as a result. A worker cannot assert its own output.

Delegation is gated on three separate conditions. The contract must declare an autonomy level of at least L3, the principal's role must carry the `workforce.spawn` capability, and every tool used by every part must already be inside the contract's authorized tools. A plan is a reviewed artifact: it is submitted, hashed and approved before any worker starts, and the approval must carry the review hash.

The parallelism budget is the smaller of the principal's limit, the contract's limit and the runtime ceiling. The worker pool never exceeds it, and the number of parts actually running is reported with the run.

The money is reserved before the first worker starts and settled afterwards, with the unused part of the reservation returned. A delegation whose mission budget is already spent is refused with `COST_LIMIT_EXCEEDED` rather than starting.

The audit chain records the submission, the start and the outcome of every delegation.

What this does not establish: the parts are independent, so there is no inter-part dependency scheduling, no checkpoint of a partially completed delegation, no resume after process loss, and no recovery of a worker that dies mid-flight beyond recording the failure. The delegated work is deterministic local tool execution, not model inference. Levels L4 and L5 remain unimplemented as behaviour: the levels exist as limits and gates, and this module implements L3 delegation only.

Run node --test test/autonomy-runtime.test.mjs, and npm run autonomy for a local rehearsal.
