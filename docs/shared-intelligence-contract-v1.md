# Commercial Foundation Phase 02A — Shared Intelligence Contract v1

Status: review candidate, offline only. This does not authorize provider traffic, customer access, payment, deployment, or tool execution.

## Existing architecture and boundaries

Agent baseline: 04329748f310f204b311d4500ed427c6c004b571.
Universe baseline: 9eeff331aa8a9fadecc3ad9aa2ee218bd54551a3.

- Agent's src/model-router.mjs accepts local-rehearsal adapters with generate({system,objective,context variant}), bounded calls, bytes and concurrency, and no fallback. src/ollama.mjs is loopback-only and rejects nonempty tool calls. Keep both unchanged.
- Agent's src/cost-ledger.mjs is a local transactional monetary ledger, not a shared customer entitlement service. Do not treat fixture usage as a real ledger transaction.
- Universe's supabase/functions/_shared/ai-provider.ts accepts systemPrompt, userMessage and chatHistory and returns text through the existing Groq adapter; its streaming reader rejects tool deltas. Keep the existing server-only credential and refund/uncertainty behavior unchanged.
- Universe's existing entitlement RPCs and sandbox billing are not replaced by this contract.

## Contract

The dependency-free ECMAScript module src/intelligence-contract.mjs defines version eternyx-intelligence-v1. The JSON fixture is test/fixtures/intelligence-contract-v1.json. All records are parsed JSON data, not arbitrary executable objects.

A request specifies schema, requestId, capability, modelId, dataClass, maxOutputTokens, maxCostMicroUsd and messages. Only synthetic text fixtures, zero micro-USD ceilings and bounded text/structured-json/tool-proposals shapes are admitted. The dataClass label is not an automated PII classifier; a future trusted service must independently establish source and disclosure permissions. System messages and model selection must be constructed by the trusted service, not accepted directly from a public client.

Model IDs are internal aliases, not API model names. Registry capabilities are intended use cases only. All real provider profiles are dormant, pricing is unverified, and only fixture-text is routable. Embeddings, reranking and audio have reserved capability names but deliberately no accepted payload shape yet. There is no networking or callable adapter in this module. No fallback, retry or external dispatch is possible through its route descriptor.

Results bind request ID, model and provider; a completed fixture contains text, a JSON object string, or bounded proposed tool calls. A proposal is not an authorized tool call: its arguments are merely a bounded JSON object, not validated against the actual tool schema. No execution authority, approvals, actual provider response attestation, tool-result continuation, streaming or hosted persistence is supplied. Those require separate integration work and the existing independent governance boundary.

Usage is synthetic or unknown; unknown values are null, not zero. Positive costs, provider-reported usage and live monetary accounting are intentionally unsupported in v1. Failure records distinguish not-dispatched and uncertain; uncertain outcomes must have unknown usage. No refund or retry decision follows from a contract error. A later version must bind trusted pricing, reservations and actual usage receipts to durable identity, enforce per-user and provider-wide budgets atomically, and reconcile ambiguous failures without assuming zero charge.

## Cross-repository acceptance

1. Agent review: pass npm test and existing Genesis, PostgreSQL and reviewed terminal gates. No changes to runtime or configuration.
2. Universe follow-up: after Phase 01 acceptance, port the exact reviewed module and fixture into the server-side shared code area. Pin Agent source commit and compare file digests; run the same positive/negative vectors in Universe CI. Test conversion of a synthetic text fixture into the existing AIChatCompletionInput, without calling the current Groq adapter. Verify unsupported structured/tool modes fail closed on that legacy text path. Do not weaken either repository's existing tests.
3. Only after both reviews, define a separately approved provider-specific transport, verified exact model IDs, endpoint shapes, commercial/privacy terms, hard free-only restrictions, quota and cost enforcement, and provider-specific usage reconciliation. Initial live acceptance must use an explicitly authorized synthetic staging request; no automatic paid fallback. No provider credential should be committed.

## Non-goals

No shared hosted gateway yet, no new database or schema, no production changes, no model activation, no live inference, no customer billing, no paid infrastructure. Cross-repository parity and live provider qualification are pending. All existing local and hosted execution interlocks are preserved.
