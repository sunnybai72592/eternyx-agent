# Seeded local tool reasoning evaluation 1.0

This is an opt-in benchmark for the existing verified objective loop, not a new model or a new execution engine. Six synthetic cases are deterministically derived from a 128-bit seed: three one-tool cases and three dependent two-tool cases. An independent expected arithmetic oracle is computed before inference. Each case requires verified receipts, correct final JSON and the exact grant count. Quality failures count and evaluation continues; an unavailable transport or changed installed-model digest invalidates the run. The inventory is checked before and after each inference and after each case. This is a tag/digest consistency check, not cryptographic attestation of the process serving inference.

Use an already installed local Ollama tool-calling model and Node 22.13+. Confirm offline server settings independently. This sends only fixed synthetic numeric cases over IPv4 loopback. No arbitrary objective, external provider, model download, account data, or hosted runtime is supported. The model server's actual egress cannot be attested by the client.

PowerShell (replace the example tag with an already installed tool-capable model):
```powershell
$env:ETERNYX_LOCAL_MODEL = "1"
$env:ETERNYX_EVALUATE_REASONING = "I_CONFIRM_OFFLINE_FIXED_TOOL_REASONING"
$env:ETERNYX_MODEL = "qwen2.5:1.5b"
npm.cmd run evaluate:local-reasoning -- 00000000000000000000000000000000
```

Omit the seed to generate a new one. Save the JSON output and compare identical seeds and case digests across model candidates. Exit 0 = all six pass; 1 = completed with quality failures; 2 = invalid or unavailable evaluation. The report includes separate single/dependent scores, per-case elapsed time, inference calls, grant/receipt/refusal counts, model digest and run/report hashes. It omits raw model replies and actual prompts (the fixtures can be reproduced from seed). Report hashes provide consistency, not independent authentication. Latency is host-dependent; no token usage is claimed. The existing exact compact JSON criterion is intentionally strict, not a general semantic grading metric.

CI uses a fake local HTTP server and real deterministic tools. It never calls a live model or asserts that any model passes. These public, reproducible synthetic fixtures are not an independently held-out intelligence test. No production, hosted DB, paid API, credentials, dependencies or automatic model selection changes.
