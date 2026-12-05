# Governed runtime — Blueprint phase 02

`src/governed-runtime.mjs` composes the governance subsystems into one execution path: a verified principal, a validated mission contract, an independent cost ledger, an append-only audit chain and the existing sentinel grant.

The order of operations in `execute` is fixed and each step can only narrow what the next one may do:

1. The principal token is verified. A forged, expired or foreign signature stops here.
2. The contract is validated field by field and must be owned by the principal.
3. Every tool the mission actually uses must appear in the contract's authorized tools.
4. The contract is authorized against the principal's role capabilities and autonomy limits.
5. The mission cost is computed and compared to the contract ceiling.
6. The funds are reserved in the ledger before any work happens.
7. The mission runs under a single-use sentinel grant scoped to the verified principal.
8. The actual cost is settled and the outcome is appended to the audit chain.

A failure releases the reservation and records a `mission.failed` entry before the error propagates. Nothing is written to the ledger or the audit chain before the principal has been verified, so an unauthenticated caller leaves no trace of its attempt beyond its own request.

The scope of every operation comes from the principal. The caller cannot ask for a different actor or tenant, and it cannot pick a resource: the resource is the local constant `local-compute`.

What this does not establish: the runtime is still local. There is no remote identity provider, no key distribution or rotation mechanism, no multi-process coordination over the ledger, and no cross-tenant isolation beyond the keying of records inside one SQLite file. Autonomy levels L3 to L5 remain unimplemented as general behaviour; the levels here are limits and gates, not a scheduler that acts unattended.

Run node --test test/governed-runtime.test.mjs.
