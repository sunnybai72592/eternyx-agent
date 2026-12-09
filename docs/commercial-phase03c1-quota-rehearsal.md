# Commercial Foundation Phase 03C1 — offline quota and cost-reservation rehearsal

Baseline: Agent main 8009a684086d9c72a87873ed781033f2b9182f6d, PR #194 merged; all six retrieved PR and main workflows successful. Phase 03C1 is a local reference implementation only. It does not finish hosted Phase 03C or authorize Phase 03D.

## Design

A separate disposable SQLite store uses BEGIN IMMEDIATE for every admission, state transition and audit event. The store is bound to one synthetic OpenRouter candidate (Muse Ember) and the existing fixed mock fixture. Agent and Universe scope labels share the same counters **only when using the same local database file**. Limits are immutable: 40 attempts per rolling 24 hours, 10 per rolling minute, one outstanding reservation and zero authorized micro-USD. Rolling windows are conservative planning controls, not claims about upstream reset behavior. Every successful admission consumes an attempt even if it later fails. The global request ID is single use; no duplicate replay, automatic retry or quota refund. The fixed mock parser determines synthetic success; malformed, rejected or nonzero/missing cost results become uncertain. Reserved and uncertain amounts are null, not zero. An uncertain attempt blocks all new admissions regardless of age.

After a crash the reservation remains held. A trusted rehearsal operator may explicitly mark interrupted reservations uncertain and reconcile only with the synthetic-no-dispatch resolution and a bounded evidence label. This is valid solely because no transport exists here. A real provider reconciliation must require independent, authoritative billing evidence and separately governed authority; the evidence label is not proof. Audit events are durable and transactional, not signed, tamper-evident or externally attested.

The caller must supply a trusted local clock, dedicated file path and synthetic scope; backward clock movement is rejected. Forward clock accuracy and filesystem integrity are operator responsibilities. Scope fields enforce record separation inside the store, not authentication; callers are trusted offline operators. No real personal identifiers, credentials, prompts, raw responses or customer records should be stored. Storage is unencrypted and grows with attempts; no automatic cleanup or retention claims. Existing cost-ledger, shared v1 contract, provider mock, runtime and hosted controls are unchanged.

## Acceptance

Ten Node tests cover zero-spend admission, persistence, cross-scope deduplication/concurrency, rolling limits, unknown-cost hold, no quota refunds, interrupted recovery, scope/clock/foreign-file rejection, and simultaneous worker contention. Run all existing CI workflows. No actual upstream consumption or monetary reservation is performed.

## Phase 03C2 — still required

Review one shared durable account-level authority accessible to both products, reusing existing infrastructure only after staging review. Define authenticated product/tenant/actor binding, atomic global and customer quotas, server-derived request identity, durable dispatch ownership/fencing, bounded recovery and independent cost reconciliation. Ensure provider account usage outside Eternyx is accounted for; verify actual provider prices, quota windows, privacy, geographic eligibility and account billing settings. Require a reviewed migration, isolation and multi-instance acceptance without altering existing workloads. No live call before explicit staging approval and all relevant gates. This PR contains no production migration, credential, transport, paid service or deployment.
