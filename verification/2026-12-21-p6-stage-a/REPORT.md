# P6 Stage A — Hosted Observability Prerequisite Verification

**Date:** 2026-12-21
**Scope:** Verification only. No application source, schema, migration, configuration or security policy was changed. No deployment, push, branch or pull request. No production credential was used. P6 remains **open**.

**Outcome: STAGE A VERIFIED**

Stage A is classified on its own terms: both Verification A and Verification B have every required check verified. P6 is classified separately and remains **OPEN** — Stage B requirements and the runtime integration gaps are unresolved, so the Phase is not closed by this report.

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

A read-only evidence-integrity audit was performed afterwards, on the same day, and is summarised in §8. It re-ran the suite and the gate and re-derived the figures from the raw evidence without regenerating anything.

## 5. Evidence files

All under `verification/2026-12-21-p6-stage-a/evidence/`:

| File | Contents |
|---|---|
| `verification-a.json` | Full Verification A report: checks, TLS observation, SCRAM mechanisms, peer certificate, named failure codes, partition drill result |
| `verification-b.json` | Full Verification B report: checks, per-case transport results, recorder counts, body hash, idempotency key |
| `recorder-requests.json` | Every request the recorder served: method, path, headers, body length, body |
| `recorder.crt`, `recorder-ca.crt` | The recorder's certificate and the CA that issued it |
| `recorder-ca.srl`, `recorder.ext` | OpenSSL by-products of the run, retained as raw evidence. `recorder-ca.srl` is the serial of the **issued** recorder certificate, recorded by OpenSSL in the CA's serial file (`259A8E38…`, matching `recorder.crt`); it is not the CA's own serial, which is `026CE858…`. `recorder.ext` is the subjectAltName extension file. Neither holds key material and neither holds a secret |
| `recorder-keys-destroyed.txt` | Record that the recorder's private keys were removed at the end of the run |

The harness scripts themselves are in `verification/2026-12-21-p6-stage-a/`. They are new files under a new directory; no existing file was modified. The whole directory was added as a single commit (`875f1a7`) containing only these thirteen files — nothing under `src/`, `test/`, `db/`, `supabase/`, `scripts/`, `docs/` or `package.json` was touched. This report was subsequently amended by the audit and by the wording corrections that audit called for. Every such amendment is a commit that changes this file and nothing else: `35bd794` and `a171f9f` are two of them, and the final wording pass follows in the commit that carries it. No amendment ever touched another file.

The two OpenSSL by-products `recorder-ca.srl` and `recorder.ext` are retained as part of the run's raw evidence and are indexed in the table above. They contain no secret and no key material.

**Redaction:** no secret appears in any evidence file. Connection strings are printed only as `host:port/database` via `redactPostgresUrl()`. The password is never printed, never written to a file and never passed on a command line. No `SUPABASE_*` value was read. The only credential material ever written to disk was the recorder's ephemeral TLS key, which was deleted at the end of the run and never left the sandbox.

One identifier is disclosed and is recorded here so it is not a surprise: the server's own rejection message in `verification-a.json` names the database role (`password authentication failed for user 'neondb_owner'`). That is a role name carried by PostgreSQL's error string, not a credential; it is an account identifier, not a secret. It entered the evidence through the server's rejection message rather than being copied out of `.env`, although the harness did read `DATABASE_URL` from `.env`, whose user portion carries the same role name.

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

---

## 8. Evidence-integrity audit

A read-only audit of this report was performed after the Stage A run. Nothing was modified, regenerated, committed, pushed or deployed **by the audit itself**, and no release gate was changed by it. The wording corrections listed at the end of this section were made in separate follow-up editing steps, each committed as a change to this file alone — `35bd794` and `a171f9f` are two of them, and the final wording pass follows in the commit that carries it. The audit was and remained read-only, and no evidence file was regenerated or altered at any point.

| Audit item | Result |
|---|---|
| Report exists and carries every requested result | **VERIFIED** |
| Every referenced evidence file exists and is readable | **VERIFIED** |
| Commands, timestamps, results and references are reproducible and internally consistent | **VERIFIED** |
| No secrets, credentials, private keys or sensitive connection strings | **VERIFIED** |
| Recording endpoint loopback-only, no real-person delivery | **VERIFIED** |
| PostgreSQL checks used only the identified disposable rehearsal database | **VERIFIED** |
| No source, schema, migration, configuration or security-policy change | **VERIFIED** |
| `verification/` holds only intended Stage A artifacts | **VERIFIED** |

Independently re-derived during the audit, from the raw evidence rather than from this report:

- The body SHA-256 in §3 (`0f5e548c…29c8a`, 303 bytes) and the recorded `Idempotency-Key` (`a233d15b…d4a`) reproduce exactly; the key re-derives from `deriveDeliveryKey({escalationId, bodyHash: sha256(sinkBody)})` against the bytes the sink received.
- The recorder path counts `{ok: 3, error: 1, slow: 1}` match both the request log and `verification-b.json`; the two `ok` requests carrying `debb2ebe…` are byte-identical, confirming key stability across repeats.
- The ephemeral port `38621` agrees across `recorder-endpoint.txt`, `verification-b.json` and the `Host` header of all five recorded requests.
- `npm test` reproduces 3118 pass / 0 fail / 16 skipped. `npm run secrets:drill` re-run over the now-tracked evidence returns `status: passed` with `findings: []` — 1236 tracked files, of which 1223 were scanned and 13 skipped as binary. `npm run accept:release-local` still reports `productionReady: false`.
- Every value in `.env` was checked programmatically against every file under `verification/`: zero occurrences of the rehearsal password, the canonical Supabase URLs, the publishable key or `GH_TOKEN`. Within `verification/` there is no `PRIVATE KEY` marker, no connection string and no `.key` file. (Outside it, the wider repository does contain `postgresql://` strings and the literal `PRIVATE KEY` marker — in the scanner's own rule pattern and in test fixtures — so the statement is scoped to the Stage A evidence directory and not to the tree as a whole.)

Corrections made to this report after the audit, all documentation-level and none touching evidence:

1. The headline classification read `STAGE A PARTIALLY VERIFIED`, which folded Stage B gaps into a Stage A verdict. Both limbs have every required check verified, so the Stage A classification is `STAGE A VERIFIED` and P6 is stated separately as **OPEN**.
2. §5 described the working tree as untracked and omitted two OpenSSL by-products from the evidence index. The tree state is now anchored to a named commit, and the index lists both by-products.
3. §5 and §8 mislabelled `recorder-ca.srl` as the CA's serial number. It is the serial of the **issued** recorder certificate; the wording now says so and gives the CA's own serial for contrast.
4. §8 claimed the absence of a `PRIVATE KEY` marker and of connection strings "anywhere in the tree", which is true only of `verification/` and not of the wider repository. The claim is now scoped to the evidence directory and the wider tree's fixtures are named.
5. §8 reported the scanner's file counts without distinguishing tracked from scanned files. It now reads 1236 tracked, 1223 scanned, 13 skipped as binary.
6. §5 stated the role name "was not read out of `.env`", which was true of how it entered the evidence but not of the harness's own reading. The wording now distinguishes the two.
7. §8 contradicted itself: it claimed the audit modified nothing and that the audit made the corrections. The audit was read-only; the corrections were a separate follow-up step.

One disclosure is recorded rather than removed, because removing it would alter evidence: the PostgreSQL error string in `verification-a.json` names the database role. It is an identifier, not a credential, and it entered the evidence through the server's rejection message rather than by being copied out of `.env`.
