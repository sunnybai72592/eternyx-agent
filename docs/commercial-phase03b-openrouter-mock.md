# Commercial Foundation Phase 03B — OpenRouter mock transport

Status: offline review only. Phase 03A PR #193 was merged at 340646a17678bb15c790a23c1f1e1d380d3d01b8, with all six PR/main workflows successful. Phase 03B does not grant live activation or resolve any pending qualification gates.

## What is implemented

src/openrouter-mock-transport.mjs is a pure request descriptor builder and simulated response parser. It accepts only the exact mock-only mode, a bounded request ID, the muse-ember alias and a fixed synthetic greeting fixture ID. It cannot accept arbitrary user prompts, endpoints, headers, keys, model options, streaming or tools. No network-capable callback, fetch client, SDK, environment access, actual clock or runtime wiring is provided.

The descriptor proposes POST https://openrouter.ai/api/v1/chat/completions with a single exact model meta/muse-ember-1.1:free, provider.only ["meta"], allow_fallbacks false, require_parameters true, data_collection deny, stream false, max_completion_tokens 128, zero prompt/completion/request/image max_price ceilings and redirect error. No authorization header is included. No dispatch is permitted. The proposal uses the documented OpenRouter fields, not confirmed endpoint-specific capabilities. Provider slug can select more than one endpoint variant; exact live endpoint and response label still require verification. The fixture expects the display label Meta. Data collection denial is not a zero-retention attestation. Zero price ceilings and free suffix are not a substitute for account-level spending and quota controls.

The envelope simulates status, content type, elapsed milliseconds and bounded JSON body, or a network failure. The 25-second deadline is simulated, not an actual cancellation/stream reader. The parser rejects redirects, non-200 responses, malformed/oversized JSON, wrong model/provider, multiple choices, partial completions, refusal and tool calls. Raw errors, reasoning and upstream metadata are not forwarded. Text output is bounded at 32 KiB; body at 512 KiB. Explicit usage must have nonnegative safe integer counts, a consistent total, completion within 128 tokens, numeric zero cost, no affirmative BYOK, and no positive/unknown optional cost-detail values. The reported cost unit is credits, not a verified monetary settlement. The parser is conservative and may reject legitimate endpoint shapes. Synthetic usage is never proof of free live inference.

Failures return a closed mock result with no text, unknown usage (null), reconciliation required, and no retry or dispatch permission. This does not establish a refund rule or real ledger transaction. The result has a separate mock schema; it cannot be treated as a live shared intelligence v1 result. Existing shared contract, Ollama, Groq, local router, hosted entrypoints, cost ledger and all runtime interlocks remain unchanged. No provider is activated.

## Acceptance and next gates

- Ten regression tests cover the exact descriptor, admission, shared contract lock, success, simulated timeout/errors, malformed/oversized envelopes, route identity, finish/tool boundaries, inconsistent cost, and output metadata isolation.
- Run existing Agent Genesis CI, PostgreSQL and reviewed terminal workflows. No existing test or runtime changes.
- Phase 03C: durable atomic attempt reservations, deduplication, shared quotas across both products, concurrency and recovery, ambiguous-cost reconciliation. This PR does not implement them.
- Phase 03D: only after commercial/geographic/endpoint privacy and pricing checks, account settings, independently verified synthetic provenance, quota enforcement and explicit staging approval. Introduce actual bounded transport and cancellation only in a separately reviewed change. No fallback or live customer requests.

References reviewed 2026-12-09:
- https://openrouter.ai/docs/guides/routing/provider-selection
- https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request
- https://learn.openrouter.ai/courses/first-request/read-the-response

No secret, provider request, credit purchase, DB change, production deployment, live adapter, or new infrastructure. Future model qualification must add reviewed profiles rather than allow arbitrary registration. No model is currently executable through this module.
