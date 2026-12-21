# P6 Stage A — Hosted Observability Prerequisite Verification

**Date:** 2026-12-21
**Scope:** Verification only. No application source, schema, migration, configuration or security policy was changed. No deployment, push, branch or pull request. No production credential was used. P6 remains **open**.

**Outcome: STAGE A PARTIALLY VERIFIED**

---

## 1. Preflight — target identification

| Item | Result |
|---|---|
| Rehearsal target positively identified | **VERIFIED** |
| Target is not a canonical Supabase host | **VERIFIED** |
| Production credentials out of scope | **VERIFIED** |
| Recording endpoint operator-owned, cannot reach a human | **VERIFIED** |

The rehearsal target is `DATABASE_URL` from `.env`, host `ep-fancy-frost-avouy2wn.c-11.us-east-1.aws.neon.tech:5432/neondb`. `identifyTarget()` classifies it as `kind: "other"` (not `supabase-direct`, not `supabase-pooled`). `resolveHostedEnvironment({target: 'rehearsal'})` accepts it and applies the transport policy `sslmode: verify-full` against the system trust anchor `/etc/ssl/certs/ca-certificates.crt`.

`SUPABASE_DATABASE_URL`, `SUPABASE_DATABASE_URL_POOLED` and `SUPABASE_PUBLISHABLE_KEY` are present in `.env` and were **not read into any process, not printed and not used**. `canonicalProjectRef()` was not consulted against a credential. The host was confirmed not to be a canonical Supabase host before any connection was attempted.

The recording endpoint is a local HTTPS server bound to `127.0.0.1` on an ephemeral port, in this sandbox. It forwards nothing, reaches no third party and cannot contact a human being. Its certificate was issued by a CA generated for this run and trusted only in the child process via `NODE_EXTRA_CA_CERTS`. The private keys were destroyed when the run ended (`evidence/recorder-keys-destroyed.txt`).

---

## 2. Verification A — hosted rehearsal PostgreSQL

**Result: VERIFIED.** All twelve checks passed.

| Check | Outcome | Evidence |
|---|---|---|
| Connection to rehearsal database | **VERIFIED** | `connected: true` |
| Read-only query succeeds | **VERIFIED** | `SELECT 1` → `readOnlyQuerySucceeded: true` |
| TLS transport encrypted and verified | **VERIFIED** | `negotiatedProtocol: TLSv1.3`, `socketEncrypted: true`, `authorized: true` |
| Peer certificate verified against the named trust anchor | **VERIFIED** | subject `*.c-11.us-east-1.aws.neon.tech`, issuer `YE2`, `authorized: true`, no authorization error |
| Hostname validation enforced | **VERIFIED** | connecting with `tlsServername: wrong-name.invalid` fails with `ERR_TLS_CERT_ALTNAME_INVALID` |
| SCRAM-SHA-256 auth negotiated | **VERIFIED** | wire observation of the server's AuthenticationSASL message: `["SCRAM-SHA-256-PLUS", "SCRAM-SHA-256"]` |
| Server identified | **VERIFIED** | `PostgreSQL 17.12 (2db63eac) on aarch64-unknown-linux-gnu`, database `neondb` |
| Named failure: bad password | **VERIFIED** | PostgreSQL `28P01` — "password authentication failed" |
| Named failure: wrong port | **VERIFIED** | `CONNECTION_TIMEOUT` (the managed endpoint drops the connection rather than refusing it) |
| Named failure: unreachable host | **VERIFIED** | `ENOTFOUND` |
| Named failure: connect timeout | **VERIFIED** | `CONNECTION_TIMEOUT` on a blackholed address |
| Outage and recovery | **VERIFIED** | `runHostDbPartitionDrill` → `status: "passed"`, all five sub-checks true |

### Outage and recovery detail

The existing drill (`src/host-db-partition-drill.mjs`) stood a transparent TCP proxy in front of the real database, reached it through the proxy with the **real host's** certificate verified (`tlsServername: real.host`), then severed and restored the link:

- `initialQuerySucceeded: true` — query works through the proxy before the cut
- `queryFailedWhenCut: true` — the live connection dies with `CONNECTION_CLOSED`
- `newConnectionRefusedWhenCut: true` — a new connection through the cut link is refused
- `recoveredAfterRestore: true` — a fresh connection works after restore
- `poolDiscardedBrokenConnection: true` — the pool discards the broken connection it held and opens a new one

Only `SELECT` statements were executed. No migration was applied, no schema was touched, no row was written, no data was deleted. `scripts/apply-hosted-migration.mjs` was **not** run.

### Noted limitations of Verification A

- `pg_stat_ssl` reports `ssl: false` for the backend session while the client's own socket is verified TLS 1.3 and authorized. The rehearsal provider terminates TLS in front of the database, so the backend view is not the transport verdict. Recorded as observed, not as a failure.
- `pg_hba_file_rules` is not readable by this role (`42501`). The SCRAM mechanism was therefore observed on the wire instead, which is the stronger evidence.
- The partition is a clean cut on loopback. It is not packet loss, a half-open link or a blackholed route. This is the drill's own standing caveat and it still stands.

---

## 3. Verification B — channel transport against the recording endpoint

**Result: VERIFIED.** All thirteen checks passed. The real `createChannelTransport` from `src/channel-delivery.mjs` was used with the real `globalThis.fetch`, so TLS verification, status handling, key derivation and the deadline are production code paths.

| Check | Outcome | Evidence |
|---|---|---|
| Successful delivery | **VERIFIED** | `ok: true`, `status: 200`, `contacted: true` |
| Exact response status | **VERIFIED** | transport reports `200`; transport state `lastStatus: 200`, `delivered: 1` |
| Rendered request-body SHA-256 | **VERIFIED** | `0f5e548c51570fd9b93630e2f7853e21a3dc84ce59aa191ae992517f17029c8a` (303 bytes) |
| `Idempotency-Key` generated | **VERIFIED** | `a233d15b42b414f1b4a207e325623dfc90d3d2bf0e1165a6d5c8f0525cbc9d4a`, 64 hex characters |
| Key is derived, not supplied | **VERIFIED** | deterministic; differs by escalation id; differs by body |
| Body integrity at the sink | **VERIFIED** | the sink received bytes whose SHA-256 is exactly the hash in the key; body parses as `eternyx-channel-delivery-v1` |
| HTTP 500 handling | **VERIFIED** | `ok: false`, `status: 500`, `reason: CHANNEL_HTTP_500` |
| Timeout handling | **VERIFIED** | `reason: CHANNEL_TIMEOUT` |
| Uncertain delivery reported on timeout | **VERIFIED** | `uncertain: true`, `contacted: true` |
| No retry exists | **VERIFIED** | the recorder — the network's own witness — counted exactly **1** request on the 500 path and exactly **1** on the timeout path |
| Delivery key stable across repeats | **VERIFIED** | the same escalation and body twice produced the same key `debb2ebe…`; a different escalation produced a different one |
| No `Authorization` header without a key | **VERIFIED** | `authorizationHeaderPresent: false` |

The recorder's own request log is the independent witness for "no retry": `{"/recorder/ok": 3, "/recorder/error": 1, "/recorder/slow": 1}`. Three successes are the three deliberate deliveries (one success case, plus the idempotency pair); one failure and one timeout, each attempted once.

`src/observability-acceptance-drill.mjs` was **not** used for this: it hardcodes `https://alerts.example.test/hook` with a stubbed fetcher and exposes no external-endpoint parameter, so it cannot be pointed at a recording endpoint without editing source, which Stage A forbids. The transport was exercised directly instead.

---

## 4. Commands run

```
node verification/2026-12-21-p6-stage-a/verification-a.mjs
node verification/2026-12-21-p6-stage-a/verification-b.mjs
npm test                       # 3118 pass / 0 fail / 16 skipped
npm run secrets:drill          # status: passed, trackedFiles.findings: []
```

`npm test` was run to confirm that Stage A changed nothing. It was not run to prove P6.

## 5. Evidence files

All under `verification/2026-12-21-p6-stage-a/evidence/`:

| File | Contents |
|---|---|
| `verification-a.json` | Full Verification A report: checks, TLS observation, SCRAM mechanisms, peer certificate, named failure codes, partition drill result |
| `verification-b.json` | Full Verification B report: checks, per-case transport results, recorder counts, body hash, idempotency key |
| `recorder-requests.json` | Every request the recorder served: method, path, headers, body length, body |
| `recorder.crt`, `recorder-ca.crt` | The recorder's certificate and the CA that issued it |
| `recorder-keys-destroyed.txt` | Record that the recorder's private keys were removed at the end of the run |

The harness scripts themselves are in `verification/2026-12-21-p6-stage-a/`. They are new files under a new directory; no existing file was modified. `git status` shows `?? verification/` and nothing else.

**Redaction:** no secret appears in any evidence file. Connection strings are printed only as `host:port/database` via `redactPostgresUrl()`. The password is never printed, never written to a file and never passed on a command line. No `SUPABASE_*` value was read. The only credential material ever written to disk was the recorder's ephemeral TLS key, which was deleted at the end of the run and never left the sandbox.

---

## 6. Stage B — still open, still listed, not fixed

These remain unaddressed. Stage A did not attempt them.

1. PostgreSQL-backed trace storage
2. Tenant-scoped trace storage
3. Signed / externally anchored trace integrity
4. Tail-truncation detection
5. Durable paging dedup
6. Retry / backoff
7. Recovery & re-arm
8. Runtime failure-watch integration
9. Escalation-surface integration
10. Real pager adapter

Carried forward from the post-implementation review of `3d0e49d`, still standing:

- The failure watch and the trace are exercised only by the drill; no runtime path calls them.
- `system-telemetry.mjs` measures only local SQLite stores, so a hosted deployment measures nothing.
- The trace chain is unkeyed and unsigned, with no external checkpoint: tail truncation and a full rewrite are both undetectable, `span_ends.detail` is unhashed, duplicate end rows can mask a root cause, and dropped append-only triggers go unnoticed.
- Watch dedup is in-memory only, has no retry, no re-arm or recovery, no incident closure, and bypasses the escalation surface.

## 7. What Stage A does not close

Verification A proves the rehearsal database path — TLS, SCRAM, named failure codes, and a real cut-and-recover — against a **disposable rehearsal** target, not the canonical Supabase project, which was deliberately not contacted. Verification B proves the **transport** against a local recorder, not against PagerDuty, Slack or any real channel; the transport remains `external: true` with a host allow-list and no pager adapter. Neither check proves that a page reaches a human, that a failure in production produces a page, or that the failure watch runs at runtime. P6 stays open and the release gate is unchanged.
