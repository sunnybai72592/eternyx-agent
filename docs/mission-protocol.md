# Mission contract and cost ledger — Blueprint phases 02 and 14

The mission contract is the boundary between intent and authority. `src/mission-protocol.mjs` validates the twelve fields of the blueprint section 15 contract exactly: no missing field, no extra field, no lenient parsing. The objective is bounded, the mission id is a UUID, the autonomy level is 0–5 and the execution mode is `bounded`, `preauthorized` or `delegated`.

A contract cannot claim more than its level permits. Production access below L4 is `PRODUCTION_ACCESS_DENIED`, external transactions below L5 are `EXTERNAL_TRANSACTION_DENIED`, and `preauthorized` or `delegated` modes below L3 are `EXECUTION_MODE_DENIED`. A contract that names a tool the principal's role cannot exercise is `CAPABILITY_DENIED`.

The governor resolves the effective scope from a verified principal. The caller never supplies the actor or tenant. A contract owned by someone other than the principal is `OWNER_MISMATCH`, a contract above the principal's autonomy level is `AUTONOMY_DENIED`, a parallel worker count above the limit is `PARALLEL_LIMIT_DENIED`, and delegation without the workforce capability is `DELEGATION_DENIED`.

Cost is money, so it is tracked in integer micro-USD. Floats cannot produce a partial or negative charge, and a limit of 0.1 USD is exactly 100000 units.

`src/cost-ledger.mjs` is the independent enforcer. It is a SQLite journal with its own `application_id` and a strict schema. A mission budget is opened once with a ceiling and the ceiling can never be raised: reopening the same mission returns the original ceiling, and a larger reservation is refused. A reservation that would exceed the ceiling is denied inside the transaction that would have created it, so no partial state survives. A settlement above the reservation is refused rather than silently charged. Records are keyed by actor and tenant, so one tenant cannot spend another tenant's budget and a mission of one actor is invisible to a second actor in the same tenant.

The ledger is separate from the model on purpose. Nothing in it can raise a limit: it has no method that accepts a new ceiling, and the ceiling is a column with a non-negative constraint. It is also separate from the prompt: a mission that asks for more money than its contract allows fails at the contract check, and a mission that costs more than the contract allows fails at the reservation check.

SQLite here is plaintext and unencrypted, and it offers no independent trust anchor: an attacker with write access to the file can rewrite history. Tamper evidence for the audit trail lives in `audit-chain.mjs`; the money trail itself is only as strong as the filesystem permissions on the database file.

Run node --test test/mission-protocol.test.mjs and test/cost-ledger.test.mjs.
