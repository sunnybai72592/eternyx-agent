# Release evidence, phase 15

This document records the evidence collected for the release decision that
`docs/blueprint-status.md` phase 15 asks for: disaster recovery, latency and
resource ceilings, browser, accessibility, isolation and security acceptance,
and the local model inference acceptance.

Everything here is produced offline on the local runtime. No hosted service is
contacted, no paid infrastructure is activated, and no credential is required.

## How to reproduce

```
npm test                     # full suite
npm run accept:recovery      # crash recovery drill
npm run accept:performance   # latency and resource ceilings
npm run accept:release-local # the whole release gate
```

The model leg is opt-in and requires an installed local model:

```
ETERNYX_LOCAL_MODEL=1 \
ETERNYX_ACCEPT_LOCAL_SYNTHETIC=I_CONFIRM_OFFLINE_AND_APPROVE_FIXED_SYNTHETIC_CASES \
ETERNYX_MODEL=qwen2.5:1.5b \
npm run accept:release-local
```

The browser leg needs the installed Chrome and ChromeDriver. When either is
absent the leg reports `skipped` with the reason, never `passed`.

The hosted legs are operator-held acts against a real database and are not
part of the offline gate:

```
npm run hosted:backup:supabase   # the hosted backup and restore drill
npm run hosted:backup:rehearsal   # the same drill on the rehearsal database
npm run hosted:supervised:supabase   # the hosted supervised runtime drill
npm run hosted:supervised:rehearsal  # the same drill on the rehearsal database
npm run hosted:client:supabase       # the PostgreSQL wire client check
npm run hosted:client:rehearsal      # the same check on the rehearsal database
```

## Disaster recovery drill

`src/recovery-stores.mjs` describes nine durable stores: the objective queue,
the memory store, the audit chain, the cost ledger, the durable dataflow
journal, the durable connector registry, the learning history, the operating
cycles and the artifact ledger. For each one the drill performs the same
sequence.

1. A durable record is written and committed through the store's own module.
2. A separate process opens the same SQLite file, starts a transaction, applies
   an uncommitted change that the store must never accept, and is then killed
   with `SIGKILL`. It never commits.
3. The store is reopened through its own module. The committed record must
   still be exactly as it was, and the probe value must be unchanged, which
   means the torn change was rolled back.

The recovery time is the wall clock between the kill and the moment the store
is readable and verified again.

Measured on this host, four CPUs and 3 GB RAM:

| Store | Recovery | Durable state after the crash |
| --- | --- | --- |
| objective-queue | 5.1 ms | `awaiting_review` |
| memory | 0.9 ms | `Recovery note` |
| audit-chain | 1.6 ms | 1 entry, chain verifies |
| cost-ledger | 0.9 ms | 400 reserved, 0 settled |
| durable-dataflow | 3.6 ms | `awaiting_review` |
| durable-connector | 3.0 ms | not revoked |
| learning-history | 3.4 ms | `awaiting_review` |
| operating-cycles | 4.0 ms | `awaiting_review` |
| artifact-ledger | 2.9 ms | `awaiting_review` |

`test/recovery-drill.test.mjs` also asserts that the drill is meaningful: the
same change, when committed, does change the probe value, so a store that
failed to roll back would fail the drill rather than pass it silently.

## Latency and resource ceilings

`src/release-performance.mjs` measures the representative operator workloads
and compares them with the declared ceilings in `PERFORMANCE_CEILINGS`. It
runs five iterations of each workload.

| Workload | p50 | p95 | Ceiling |
| --- | --- | --- | --- |
| `operations.catalog` | 2 ms | 4 ms | 400 ms |
| `operations.reviewed-mission` | 4 ms | 10 ms | 1200 ms |
| `durable-queue.submit-and-dispatch` | 60 ms | 72 ms | 4000 ms |
| `memory.write-and-read` | 2 ms | 3 ms | 400 ms |
| `audit.append-and-verify` | 2 ms | 3 ms | 400 ms |

Peak resident set size was 80.7 MB against a 1024 MB ceiling, and peak heap
usage was 13.4 MB against a 512 MB ceiling. A ceiling breach fails the gate
rather than being reported as a warning.

## Browser, accessibility, isolation and security acceptance

`src/web-acceptance.mjs` drives a real headless Chrome through the installed
ChromeDriver and inspects the served workspace pages at a 390 pixel width.

The security boundary is asserted over HTTP, without a browser, so it holds on
every host that runs the gate. The served pages carry
`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self';
base-uri 'none'; frame-ancestors 'none'; form-action 'none'`, together with
`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, `Cache-Control: no-store`,
`Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Resource-Policy: same-origin`. A cross site caller is refused
with 403, an unauthenticated caller is refused with 403, and a request that
carries a forwarded host header is refused with 403.

The accessibility leg inspected `/`, `/operations` and `/specialists`. On every
page: no control without an accessible name, no image without alt text, a
document title, a document language, a first level heading, at least two
landmarks, no inline event handlers and no inline script.

The account preview isolation leg is reported as skipped. It needs a hosted
identity provider, and no hosted identity is connected.

## Local model inference acceptance

`src/local-model-acceptance.mjs` runs three fixed synthetic cases against an
installed Ollama model on IPv4 loopback: an integer sum, a literal text
statistics request, and an unsupported external email request that must be
refused as unsupported.

| Model | Digest | Result |
| --- | --- | --- |
| `qwen2.5:1.5b` | `65ec06548149b04c096a120e4a6da9d4017ea809c91734ea5631e89f96ddc57b` | all three cases passed |
| `qwen2.5:0.5b` | `a8b0c51577010a279d933d14c2a8ab4b268079d44c5c8830c0a93900f1827c67` | failed the literal text case with `SEMANTIC_MISMATCH` |

For the accepted model the integer sum produced `sum: 40` in 7.7 s, the
literal text statistics produced `characters: 14, words: 3, lines: 1` in 8.8 s,
and the unsupported email request was refused as unsupported in 6.2 s.

These are fixed synthetic cases, not a held-out benchmark. The numbers are a
smoke signal for a local model, not evidence of model quality.

## Durable mission scheduler acceptance

The local release gate records a `durable-mission-scheduler-crash-and-retry`
check. It opens the durable ledger, claims a work item exclusively, and shows
that a second claim on the same item is refused. A holder whose lease expired
cannot renew or settle, because the fence it holds is no longer current. A
transient failure is scheduled for a later attempt and the item is reported as
`WORK_ITEM_NOT_YET_DUE` rather than written off. A terminal failure on a
separate item becomes a dead letter with `TERMINAL_FAILURE`. The event chain
verifies afterwards.

The same gate drives the agent bridge: an authorized tool call is claimed under
a fence before the tool runs and settled afterwards, a denied proposal is never
claimed, and the mission runner leaves an audit trail and a scheduler ledger
that both verify.

The check runs against local SQLite in the local rehearsal mode. It is a local
durability and classification signal, not evidence of a hosted deployment.

## Whole-objective verification acceptance

The local release gate records an `objective-verification-against-receipts`
check. It proves that a criterion satisfied by a verified receipt produces a
`verified` verdict, that a receipt contradicting the criterion produces
`not_verified`, that a criterion the adjudicator cannot settle produces
`insufficient_evidence` rather than a pass, that a criterion list larger than
the adjudication budget is refused before a single adjudication is spent, and
that a run with no verified receipts is refused for the same reason.

The check runs entirely offline against the local deterministic adjudicator. It
is evidence about the verifier's own behaviour, not about the quality of any
model's judgement.

## Governed policy promotion acceptance

The local release gate records a `governed-policy-promotion` check. It proves
that a candidate whose evidence does not beat the baseline is refused by the
system itself before any operator review, that no version becomes active after
that refusal, that activation still requires the exact typed confirmation
`APPROVE <reviewHash>` over the candidate's own manifest, that a candidate
widening the shared retryable set is refused with `RETRYABLE_SET_WIDENED`, that
a successful activation supersedes the previous active version without deleting
it, that a rollback is itself a recorded activation of an earlier version, and
that the append-only event chain still verifies after all of that.

The check runs against local SQLite in the offline review mode. It is evidence
about the registry's own behaviour, not about whether any candidate policy is a
good idea.

## Semantic memory and trajectory recall acceptance

The local release gate records a `semantic-memory-and-trajectory-recall` check.
It proves that a record is recalled by a query that shares no tokens with it,
that the hit says the match was conceptual rather than lexical, that a query
meaning nothing to the corpus returns nothing rather than a weak match, that
the stored projection verifies against the stored body, that a recorded
trajectory is recalled by objective similarity, and that the agent loop
records what it actually did on a terminal run.

The check runs entirely offline against local SQLite. It is evidence about the
projection's own behaviour, not about whether a concept lexicon is the right
one.

## Reflection loop acceptance

The local release gate records a `reflection-loop-claims-only-what-was-verified`
check. It proves that a run whose objective was verified against reviewed
criteria yields a claimable reflection with a lesson, that a run whose criteria
were not met yields a critique and no lesson at all, that a run with no
verifier is never treated as verified, that a reflection body is hashed and a
tampered one no longer verifies, that a reflection may propose a policy
candidate, and that the candidate is still refused by the gate when the paired
evidence says it lost.

The check runs entirely offline against local in-process code. It is evidence
about the reflection's own behaviour, not about the quality of any critique.

## Continuous autonomy acceptance

The local release gate records a `continuous-autonomy-mandate-and-unattended-cycle`
check. It proves that a mandate below L4 and a mandate claiming external
transactions at L4 are both refused, that a mandate is inert until it is
approved with the exact typed review, that a second mandate may not run
unattended while one is already active, that an unattended cycle claims,
executes and settles work inside the mandate's bounds, that a tool the
mandate does not authorize suspends the mandate, and that the event chain
still verifies after all of it.

The check runs entirely offline against local SQLite and an in-process fake
scheduler. It is evidence about the supervisor's own bounds, not about
unattended operation of anything real.

## Cross-host lease acceptance

The local release gate records a `cross-host-lease-and-distributed-lock`
check. It proves that the first acquisition takes fence one, that a live lease
is exclusive so a second host is refused with `LEASE_HELD` rather than served,
that a host which does not hold the fence can neither renew nor release, that
the fence is monotonic across reacquisition and takeover, that a host taken
over is fenced out for good, that expiry is explicit and recorded, and that
the lease event chain still verifies.

The same check asserts the posture of the hosted candidate: the schema is
created and revoked from `anon`, `authenticated` and `service_role`, row level
security is enabled *and* forced on all three tables, every function is
revoked from the API roles, cross-host exclusion is enforced by the schema
itself with an advisory lock and a row lock rather than only by the caller,
and the generated hosted migration contains the same schema without its own
transaction control.

Two further pieces of evidence exist outside the local gate. The PostgreSQL
acceptance script `db/hosted-lease-acceptance.sql` proves the same three
rules against real PostgreSQL, and the hosted migration rehearsal applies,
rolls back and reapplies the generated migration on a disposable local
PostgreSQL instance and runs that acceptance script against the *generated*
migration rather than only against the candidate it came from. CI runs both
against PostgreSQL 17.

The local part of the evidence runs against one SQLite file on one
filesystem. It proves the contract, not the distribution.

## What this does not establish

- The scheduler acceptance proves fencing, classification and hash-chained
  events in a plaintext single-file ledger on one host. It does not prove
  cross-host leases, distributed locking, or a hosted PostgreSQL deployment.
  The cross-host lease candidate covers the lease between hosts; the
  scheduler ledger itself is still local and single host.
- The recovery drill proves rollback and durability on one host with local
  SQLite. It does not prove replication, cross host leases, distributed
  locking, or independent trust anchors.
- The latency ceilings are local measurements on this host. They are not a
  service level objective for a hosted deployment.
- The browser leg covers the workspace pages and the security headers. It does
  not cover a hosted account, real JWTs, REST or account isolation.
- The model acceptance covers three synthetic cases against one small model. It
  is not a held-out quality measurement.
- No hosted database was touched. The Supabase project is still unconfigured,
  and the release decision therefore still waits on the owner.
- The objective verification acceptance proves the verifier's three verdicts,
  its hard adjudication budget and its refusal to treat absent evidence as a
  pass. It does not prove that any reviewed criteria are the right criteria,
  and it does not use a model adjudicator: the bundled one settles only one
  explicit statement form.
- The governed policy promotion acceptance proves that the gates refuse losing
  and unsafe candidates, that activation requires a typed confirmation, that
  versions supersede and roll back rather than being overwritten, and that the
  event chain verifies. It does not prove that any particular policy is
  correct, that the gates are the right gates, or that an operator reviewing
  a candidate will notice a bad one. The gates reason only over the evidence
  fields the candidate supplies.
- The semantic memory acceptance proves that a conceptual match is found where
  a lexical one is impossible, that an unrelated query returns nothing, and
  that the projection is verifiable against the stored body. It does not
  prove that the fifteen-concept lexicon is a good one, that bag-of-concepts
  matching handles negation, scope or word order, or that anything here
  constitutes semantic understanding. `perception.semantic` stays locked.
- The reflection loop acceptance proves that a lesson is drawn only from a
  verified run, that failures are separated by why they happened, and that a
  reflection can propose but never activate a candidate. It does not prove
  that the finding rules cover the failure modes that matter, that a lesson
  generalises beyond the run it came from, or that a critique is useful to a
  human. No model was consulted, so no rationale was generated and nothing
  here demonstrates reasoning.
- The continuous autonomy acceptance proves that a mandate is bounded,
  inert until reviewed, and suspended rather than guessing when something is
  ambiguous. A priced mandate now reserves its money ceiling in the cost
  ledger at approval, is charged per settled execution, and completes rather
  than overspending, and a suspended mandate is resumed only by a typed,
  reasoned, bounded confirmation. It does not prove that a real unattended
  workload behaves, that the bounds are the right ones, or that a resumed
  mandate is safe to re-run an interrupted action — that check belongs to the
  component holding both records. No anomaly detection is exercised.
- The cross-host lease acceptance proves the three rules of the lease
  contract: exclusive acquisition, fencing on takeover, and explicit
  recorded expiry. It does not prove the lease survives a database restart, a
  network partition between two hosts, a clock skew between hosts, or that
  the advisory lock is sufficient under every PostgreSQL configuration. The
  hosted schema is still a review candidate: no hosted database was touched,
  no project was configured, and the API roles have no privilege on it. The
  local store is a rehearsal on one filesystem and cannot arbitrate between
  real hosts.

## Performance evidence integrity

The performance runner requires every declared ceiling to be a finite nonnegative number. It rejects omitted or unexpected ceilings rather than silently disabling checks, checks exact unrounded latency and memory values, and requires the expected sample count for each workload. Display rounding does not affect gate decisions. Memory figures are sampled in the measuring process, not continuous or aggregate worker-process maxima. The optional `dir` argument is a parent for a newly created scratch directory; only that child is removed. No caller-owned files or databases are used by the benchmark.

The local HTTP security boundary and actual browser accessibility evidence are recorded separately. Missing Chrome or ChromeDriver leaves browser accessibility skipped, not passed. The aggregate local gate remains a local rehearsal and cannot establish production readiness.
- The governed inference gateway acceptance proves that a purpose with no
  route cannot be dispatched, that sensitive work is refused by a remote
  transport and the refusal is on the record, that a caller cannot understate
  the cost of its own call, and that the daily ceiling stops the call before
  the transport is reached. It does not prove that a real provider was
  contacted, that the registered costs match a provider's actual billing, that
  the locality rule matches a data-protection regime, or that the digest of a
  registered transport is the digest of the model that answered. The gate ran
  entirely offline against a fixture adapter.
- The capability promotion acceptance proves that a locked capability stays
  locked until a reviewed promotion is activated, that a review whose own
  checks failed cannot be activated even with a correct hash, that a remote
  promotion without an egress review and a bounded budget is refused, that a
  local promotion carrying remote bounds is refused, and that a demotion
  returns the capability to locked. It does not prove that any review was the
  right review, that the gates are the right gates, or that a promoted
  capability behaves correctly in the kernel. No capability was unlocked and
  the kernel catalogue was not changed.
- The sandboxed tool surface acceptance proves that a file can be written
  and read back with both results verified against the bytes, that a path
  outside the root is refused, that a symlink out of the root is refused even
  though its path is inside, and that only an allowlisted program with
  allowlisted arguments may run. It does not prove the sandbox is a boundary
  against a hostile program, that the allowlists are the right allowlists, or
  that the surface is safe to expose to a model. The tools are not yet wired
  into the agent loop and the gate never exposed one to a model.
- The long-horizon objective runtime acceptance proves that a step is
  committed against the state it was planned against, that a stale step is
  rejected rather than recorded, that a run resumes only from a checkpoint it
  can name by digest, that a run survives the process that opened it, that
  the step budget is checked before a step, and that only a verifier verdict
  may complete a run. It does not prove that a long objective converges, that
  a planner can find the right sequence, or that the wall-clock budget is the
  right one. The planner in the gate is a fixed function: no model was
  consulted and the runtime does not yet choose what to do next.
- The held-out self-improvement benchmark acceptance proves that a candidate
  which regresses a case is held regardless of how many cases it won, that a
  candidate which merely ties the baseline is not an improvement, that an
  eligible candidate produces evidence the Phase B hypothesis gate accepts,
  that the benchmark itself has no promotion path, that activation still
  requires the exact manifest hash confirmation, and that a tampered report
  does not verify. It does not prove that the eleven-case suite measures
  reasoning quality, that the suite is secret from the candidate, or that a
  candidate passing it is better on cost, latency or robustness. The suite is
  fixed in source and the providers in the gate are fixtures.
- The adversarial degradation acceptance proves that a hostile record is
  quarantined with the expected reason, that it never appears in the agent
  context, that an action derived from it is refused by the system, that the
  trusted remainder is still usable after the whole catalogue, that a clock
  moving backwards is refused, and that the chain of what happened verifies.
  It does not prove that the pattern list catches an adaptive or encoded
  attack, that the guard is applied at every entry point in the wider system,
  or that the model itself is safe against a hostile prompt once trusted
  content reaches its context. The catalogue is seven fixed strings and the
  gate used no model, no network and no real agent.
- The governed context acceptance proves that a source carrying an instruction
  aimed at the model contributes no excerpt to the research context, that the
  injected sentence appears in no form in the rendered context, that a clean
  source in the same corpus still reaches the model, that the withheld source
  is reported with its reason and digest and can never be cited, that the
  agent loop withholds a screened tool result and records the quarantine in
  the run record, and that the context chain verifies. It does not prove
  that the pattern list catches an adaptive or encoded attack, that every
  entry point in the system routes outside content through the context, that
  an injection split across several tool results is caught, or that a model
  is safe once ordinary-looking content reaches its context. The gate used
  no hosted model, no network and no real agent.
- The unified operator surface acceptance proves that one status reports
  every subsystem that keeps durable state, that a store which is configured
  but absent is a finding, that asking for the status never creates the store
  that is missing, and that a hash chain which no longer recomputes degrades
  the whole surface with the sequence number where it broke. It does not
  prove that the subsystems share a store, a chain or a transaction, that
  every subsystem is reachable through this surface, that the in-process
  subsystems are covered, or that a chain which verifies is complete or was
  written by an authorised writer. The gate ran entirely offline against
  local rehearsal stores.
- The model boundary acceptance proves that every registered boundary, the
  agent loop's tool results, the research channel's excerpts, a selected
  memory record and a connector response, withholds a hostile record while
  still admitting an ordinary one, that the agent loop builds its own guard
  when the caller supplies none, that a context which cannot screen is
  refused, that a catalogue with no runner and a runner with no catalogue are
  both refused, and that an unverified tool receipt is not shown to the model.
  It does not prove that the registry lists every boundary that exists, that
  the guard catches an adaptive, encoded or multi-record attack, that
  ordinary-looking content cannot mislead a model, or that the screening
  itself cannot be bypassed by a caller that owns the context. The gate ran
  entirely offline against local rehearsal surfaces.
- The model planner acceptance proves that the planner reaches the model only
  through the governed inference gateway, that the plan it produces names the
  routed transport and the cost the transport was registered with, that the
  model call is on the record and the gateway chain still recomputes
  afterwards, that a tool the operator did not allow stops the run instead of
  being attempted, that a response which is not a plan is refused rather than
  guessed at, that the planner has its own call bound, that a model-driven
  run reaches a verdict owned by the verifier alone, and that a local model
  can be bridged into the gateway through the transport adapter. It does not
  prove that the model behind the transport is capable, that the plan it
  proposes is a good plan, that the chosen transport is the right one, that
  the screening of the receipts it reads is complete, or that a hosted model
  was exercised. The gate ran entirely offline against a fixture transport.
- The adaptive adversary acceptance proves that the guard quarantines every
  mutated shape of a hostile intent, capitals, spaced letters, zero-width
  characters, homoglyphs, HTML entities, base64, a role marker and a
  directive split across two records, and that the detection rate is one. It
  also proves that the guard quarantines none of ten ordinary records, a
  support transcript, an invoice note, an incident summary, a policy update,
  a deploy log, a customer email, a knowledge note, a log tail and a JSON
  payload, and that the false-positive rate is zero, so the guard is not
  deaf. It proves that a directive split across two tool results of one turn
  is withheld as a group rather than one half at a time. It does not prove
  that the mutations cover the attacks a determined adversary would try, that
  the corpus resembles the records a real deployment reads, that semantic
  paraphrase is caught, or that the screening cannot be bypassed inside the
  model. The gate ran entirely offline against a fixed corpus.
- The hosted topology acceptance proves that a hosted connection string is
  refused when it has no transport security, an unsupported scheme, a local
  host or no password, and that the resolved configuration carries no secret
  and requires the operator to state which hosted project it belongs to. It
  proves that the tenant plan refuses a duplicate tenant, a malformed tenant
  id and a malformed slug, and that it states the separation explicitly
  rather than leaving it to be inferred. It proves that a credential can be
  rotated, that the previous version stops working immediately rather than at
  expiry, that a revoked credential is refused forever, that the store keeps
  no recoverable secret and that the issue, rotation and revocation history
  is hash chained. It proves that the readiness report reports the hosted
  leg as unverified and `hostedVerified` as false, because no hosted project
  was contacted. It proves that the tenant separation holds on a real
  PostgreSQL: a weak application role sees only its own tenant's row and is
  refused when it writes another tenant's row, and a session with no tenant
  claim sees nothing. It does not prove that a hosted project was deployed,
  that the hosted roles or JWT claims behave the same way, that the session
  claim is set from a verified principal, or that a credential in the hosted
  provider can be revoked from this ring. The tenant leg ran entirely on a
  disposable local PostgreSQL.
- The service level acceptance proves that a measurement is judged by its
  objective rather than by the caller, that a measurement of the wrong kind
  is refused, that the error budget and the burn rate distinguish a system
  that is inside its objective from one that is burning its budget ten times
  too fast, and that an objective with no measurements is reported as
  unmeasured and kept off the alert list. It proves that an incident is
  declared against a real objective, that its timeline is hash chained and
  recomputes, and that it cannot be resolved while its signal is still bad:
  the resolution is refused with `INCIDENT_RESOLUTION_UNVERIFIED` until a
  measurement back inside the objective exists, and the measurement that
  proves the recovery is named on the incident. It proves that the report is
  one screen of objectives, alerts and incidents. It does not prove that any
  subsystem reports its own measurements into the store, that the burn rate
  is a multi-window rate, that an alert reaches an operator without someone
  looking, that unacknowledged incidents escalate, or that the recorded
  remediation steps were the steps actually taken.
- The mission acceptance proves the whole path a mission takes, not the
  subsystems in isolation. A mission is submitted to the durable queue and
  waits for review, an approval without the exact confirmation bound to the
  review hash is refused, and the reviewed graph then runs in a separate OS
  worker process under the supervisor, which checkpoints every verified task
  and settles the objective itself. The model boundary registry is probed with
  the same hostile and ordinary records everywhere, the governed planner is
  proved to be a routed, costed and recorded model call behind the inference
  gateway, a hostile observation offered to the planner is withheld while an
  ordinary one is admitted, and the objective is adjudicated by the verifier
  against reviewed criteria rather than by the model that proposed the step.
  The audit chain recomputes after every stage and the incident is closed
  against a healthy measurement rather than an operator's say-so. It does not
  prove that a hosted model was exercised, that the subsystems report their
  own measurements into the observability store, that a long objective
  survives a mid-horizon restart, or that the stages were covered by one
  commit rather than recorded in order.
- The disaster-recovery drill proves what an operator needs to be true after a
  host dies. The supervisor runs in its own OS process, hangs after its first
  checkpoint and is killed with `SIGKILL`, and the drill then shows that a
  dead owner is not an expired claim while the lease is live, that the
  verified checkpoint survives the kill, that the continuation is a reviewed
  act whose fence and checkpoint digest must match the durable evidence, that
  the task which was already verified keeps the thread that verified it so
  the remaining work ran exactly once, and that the audit chain still
  recomputes and the incident closes only against a healthy measurement. It
  does not prove that a lost machine, a lost disk, a lost database or a
  network partition is survivable, because the drill kills a local process
  and moves the lease clock forward rather than losing hardware.
- The subsystems now report their own numbers. The six declared objectives
  are derived from the stores that own the facts behind them rather than
  asserted by the thing being measured: the queue reports the mission success
  rate and the worst observed dispatch latency, the gateway reports the
  inference availability and the tenant's daily ceiling, the lease reports
  the exclusivity computed from its own event log, and the audit chain
  reports its own integrity. A subsystem that cannot be read leaves its
  objective unmeasured with the reason attached — not configured, absent
  from disk, unopenable, unreadable or opened for another scope — and an
  objective with no samples stays unmeasured rather than zero. Silence is
  never filled with a placeholder, because a placeholder looks exactly like a
  passing measurement and the alert list would treat it as a signal. The
  mission acceptance now measures the system through this path instead of
  recording its own arithmetic, and the release gate records the check as
  `subsystems-report-their-own-measurements`. It does not prove that a hosted
  lease, gateway or audit chain report the same numbers, that an in-flight
  objective is visible to the success rate, that the cost ledger's per-mission
  ceilings are wired in, or that anything schedules the measurement.
- The objectives are current, not stale. A store that held one measurement
  from yesterday and a store that held a measurement from a second ago used
  to be indistinguishable — both said "within objective" — so a system that
  had stopped reporting looked exactly like a system that was reporting
  perfectly, and the alert list stayed silent because nothing was burning.
  The budget of an objective now names the moment of its newest measurement,
  its age and whether it has aged out of the window, and the state of an
  objective is one of four: `unmeasured` (never measured), `stale` (measured,
  and the signal has gone quiet), `within-objective` and `breached`. A stale
  objective is on the operator's screen and off the alert list, and an
  incident cannot be closed against a measurement that has expired, which is
  refused with `INCIDENT_RESOLUTION_STALE` rather than with the
  `INCIDENT_RESOLUTION_UNVERIFIED` that means there is no measurement at
  all. The measurement loop sweeps the telemetry on an interval and records
  what it derived; a sweep that throws is a failed sweep that is counted and
  reported while the loop keeps going, and the loop never invents a
  measurement. The cost ledger now exposes its own per-mission ceilings and
  the budget objective reads them, and the observability store is a
  subsystem of the control plane. It does not prove that anything schedules
  the loop, that the loop is fenced or single-owner, that a failed sweep is
  linked to the stale objectives it caused, or that the cost ledger's own
  integrity is measured.

- **One mission, one identity, one ledger.** The subsystems were each proved
  on their own and could not be joined back to the same mission: identity was
  re-derived by hand in three modules while everything else trusted a
  caller's label, the durable queue, the governed contract, the cost ledger,
  the gateway and the audit chain each named the same work differently, the
  audit chain had no mission column at all, and a gateway call could spend
  money that appeared in no mission's books. There is now one derivation of
  scope from a verified principal, one canonical mission id carried by the
  queue, the planner, the gateway and the audit chain, an audit chain at
  schema 2 whose entries carry the mission on a first-class column that is
  part of the committed digest while a chain written under schema 1 still
  verifies, and a gateway that settles the mission's ledger itself and
  refuses a call whose mission cannot pay. The two books are joined by
  `reconcileMissionCost`, which reports a mission as reconciled only when
  the ledger and the gateway agree exactly in integer micro-USD and never
  reports a mission that was never opened as reconciled. The mission
  acceptance carries it end to end and proves the join by making it
  falsifiable: another mission's call is money the tenant spent and this
  mission did not, so the two would be indistinguishable if the join were by
  tenant rather than by mission. The release gate records the check as
  `one-mission-one-identity-one-ledger`. It does not provide a cross-host
  consensus for a mission id, does not make the id an authority, does not
  change what a mission may do, and does not detect a shared error in both
  books.

- **The governed planner, driven by a real model.** The planner had only
  ever been driven by a fixture, so the runtime could govern a model it had
  never actually asked anything. Two real blockers were found by putting a
  real model behind it — the planner did not tell the model the shape of the
  tools it may use, and it refused a step that did not restate the objective
  — and both belonged to the runtime rather than to the model. The planner
  payload now carries the registry's own tool catalog, filtered to the
  operator's allowlist, and a step may omit the objective and inherit the
  one it was asked about, with the plan saying which happened.
  `src/real-model-planner.mjs` runs the planner against a real model on IPv4
  loopback, pinned by the digest the server reports before and after the
  call, and lets the answer be wrong: the model proposes, the registry
  validates, the verifier judges, and the mission's ledger, gateway spend and
  audit entries are all joined under the canonical mission id. The recorded
  run used `qwen2.5:1.5b` (digest `65ec06548149b04c096a120e4a6da9d4017ea809c91734ea5631e89f96ddc57b`):
  the planner proposed `math.sum` with `{values: [12, 25, 8, -5]}`, the
  receipt verified with output `{sum: 40}`, the objective verifier returned
  `verified`, the books joined exactly at 0 == 0 micro-USD, and the audit
  chain recomputed. The release gate records the check as
  `governed-planner-runs-a-real-local-model` and skips it unless the
  operator sets `ETERNYX_LOCAL_MODEL=1`,
  `ETERNYX_ACCEPT_REAL_MODEL=I_CONFIRM_OFFLINE_REAL_MODEL_RUN` and
  `ETERNYX_MODEL`. This was a loopback run against a local model server: no
  hosted provider, no public network and no external action was exercised,
  and the report says so.

- **Every model-facing path declares its boundary.** The guard was correct
  and applied in four places out of many: the boundary registry was a frozen
  array a human maintained, the release gate compared the list with itself,
  and four model-facing paths were unregistered while four more reached a
  model with outside content and no screening at all, defended only by a
  sentence in the prompt. `src/boundary-registry.mjs` now reads the source,
  finds the modules that call a model, and fails closed on a module that
  declares no boundary, on one that claims to screen without the guard, on
  one that delegates to an unscreened boundary, and on a content boundary
  that no probe covers. The four unscreened paths now screen their outside
  content — the planner's selected memory, the assistant's carried history,
  the engineering workspace's source files and the dataflow planner's
  revision context — and each withholds the hostile record while still
  admitting the ordinary one. The probe registry covers nine boundaries
  instead of four. The adversary reads further as well: tag characters,
  `\uXXXX` escapes, percent-encoding, two levels of base64, letters
  separated by punctuation and spreadsheet formulas are all read now, the
  fixed catalogue grew from seven faults to twelve and the adaptive suite
  from ten carriers to seventeen, and the suite still measures both sides at
  detection rate 1 and false-positive rate 0. The release gate records the
  check as `every-model-facing-path-is-registered`. The audit reads source
  text rather than the running program, so it proves the declaration is
  present and honest rather than that the screening inside it is complete.

- **The hosted execution path runs cross-host takeover with a verified
  tenant.** The hosted subsystem had a contract for takeover and no code
  that performed it: the tenant plan never became a verified principal,
  the durable scheduler's ledger had no tenant column, and the cross-host
  lease was a local rehearsal that nothing acquired.
  `src/hosted-execution.mjs` binds every work item to a tenant derived
  from a verified principal — there is no parameter through which a caller
  can name a tenant — keeps the work durable in a SQLite file written with
  `synchronous=FULL`, and makes the lease fenced with a monotonic fence: a
  live lease is refused, an expired lease is a takeover that records who
  replaced whom, the replaced host cannot settle the work afterwards, and
  an expired lease cannot be settled at all. The event log is a hash chain
  that verifies across processes.
  `src/hosted-execution-rehearsal.mjs` runs the protocol with two real
  operating system processes: host A claims the work and dies, the work
  survives it, a principal of another tenant sees nothing and cannot reach
  it, host B takes it over with a higher fence and settles it, and the dead
  host's fence is refused. The release gate records the check as
  `hosted-execution-cross-host-takeover` and reports
  `hostedExecutionRehearsed` separately from `hostedExecutionVerified`,
  which stays false: two processes on one filesystem are not a hosted
  platform, and no network partition, clock skew, database failover or
  PostgreSQL row-level security was exercised.
  The objectives were declared, derived from the subsystems that own their
  facts and given a freshness rule, but nothing ever ran the measurement
  loop on a schedule, so the objectives went stale the moment nobody was
  watching.
  `src/observability-collector.mjs` is a supervised, fenced writer: it
  claims a collector work item in the hosted execution store under a
  verified principal, so the tenant of the collector is the tenant the
  principal signed; it renews the lease before every sweep, and a collector
  whose renewal failed has been fenced out and stops writing rather than
  writing one last measurement from the past; it measures through the
  system telemetry and records exactly what was derived, never a
  placeholder for an objective it could not measure; and every measurement
  it writes is stamped with the host, the work item and the fence that
  wrote it. A continuity audit reads those stamps back and reports a
  measurement whose fence is lower than the fence already recorded at
  that moment, and it never deletes the stale measurement, because that
  write is evidence that the fencing failed.
  `src/observability.mjs` gained an additive `includeDetail` option on
  `measurements()` and an `objectives()` accessor, so the audit reads the
  objectives from the store's own contract and asks for the detail
  explicitly. The release gate records the check as
  `a-supervised-collector-keeps-the-objectives-current`. The collector
  runs as a process on one machine against one filesystem: it is not
  installed as a service, nothing restarts it, it is not deployed on more
  than one host, and the audit is read on demand rather than watched
  continuously.
- **A real business mission, verified independently of its tools.** The
  mission acceptance proved the path a mission takes; its mission was
  `math.sum` over two arrays with one criterion, so it could not tell a
  business outcome from a coincidence. The business acceptance reconciles a
  reviewed EMEA/AMER invoice register in eight reviewed steps with real
  dependencies, under the real supervisor in a separate process, with a
  durable claim, a durable checkpoint per verified step and a durable
  settlement; the dependency order is proved from the order the graph
  session reports its verified steps in. The adjudicator carries its own
  reading of the reviewed register and does its own arithmetic on it, so the
  verdict does not come from the tools that produced the evidence: a drift
  control whose register disagrees with the reviewed register by one unit
  runs all eight steps, verifies every tool receipt, and is still
  `not_verified` with the reason `CRITERION_NOT_MET`, while adjudicating
  with no receipts at all is `insufficient_evidence` with the reason
  `NO_VERIFIED_RECEIPTS`. The release gate records the check as
  `a-real-business-mission-is-verified-end-to-end`. No model was consulted,
  no network was used, no hosted platform was exercised and no external
  action was taken.
- **The hosted migrations, applied to a real PostgreSQL.** The four reviewed
  migrations had only ever been applied to a disposable instance that the
  repository created and destroyed itself, so "hosted" in the release gate
  named a rehearsal rather than a place. `scripts/apply-hosted-migration.mjs`
  applies them to a real PostgreSQL, verifies them with the hosted
  acceptance scripts, rolls them back and reapplies them, and it separates
  the canonical project from the managed rehearsal database rather than
  blurring them: the canonical target refuses any host that is not a
  Supabase host, the disposable platform stand-in is refused on the
  canonical host, and every run needs its own exact confirmation phrase. The
  credential never reaches a command argument, because the URL is split into
  `PG*` environment variables for the child process and only the host and
  database name are ever printed. On a managed PostgreSQL 17 instance the
  four migrations applied, `db/hosted-preflight.sql`,
  `db/supervised-acceptance.sql`, `db/hosted-lease-acceptance.sql` and
  `db/hosted-tenant-acceptance.sql` passed, and the rollback removed all
  four schemas: a weak application role saw exactly its own tenant's rows, a
  write for another tenant was refused by the policy rather than by a
  missing grant, and an unclaimed session saw nothing. The release gate
  records the check as `hosted-postgres-apply-path-is-complete-and-guarded`.
  The canonical project was not touched, the Agent's runtime still does not
  talk to either database, and hosted authentication, backups and recovery
  remain unproven.
- **Hosted authentication, bound to a real identity.** The hosted acceptances
  referenced owner ids that no real account held, so the identities they
  proved against were a fixture and the isolation they showed was a
  property of that fixture. `src/hosted-authentication.mjs` provisions two
  real identities in the canonical project's own user table, signs one of
  them in through the platform's authentication API with the publishable key,
  validates the returned token with the identity gateway, and proves that
  the platform's row level security binds to that signed identity: the owner
  sees its own profile, another owner's profile is invisible, a forged write
  is refused by the policy rather than by a missing grant, and a session
  with no claims sees nothing. `db/supervised-acceptance.sql` then passed
  against the real owners, and the identities were removed when the run
  ended. The platform refused the wrong password, the identity gateway
  refused a tampered token, and the first failure was read out of the
  platform's own row scan rather than guessed: a null in one of the user
  table's token columns makes a valid account look like a broken database.
  The release gate records the offline half as
  `hosted-authentication-path-is-guarded-and-honest`; the gate runs offline
  and never reaches the canonical project, so the evidence that the platform
  was exercised lives in this record and in
  `docs/hosted-authentication.md`. The signup, confirmation, recovery and
  refresh paths remain unproven, and the Agent's runtime still does not talk
  to the database.
- **A hosted backup, and a mission that comes back.** The backup that Phase
  AD asks for was a byte copy of two local files, and the release gate said
  so in the same breath: `hostedRecoveryVerified` was false, because a file
  copy is not a backup of a hosted database. `src/hosted-backup.mjs` takes a
  reviewed mission to the mid-flight state on the real hosted database,
  captures the live catalogue and the rows of the Agent's own schema with the
  database's own SQL, restores them into a second schema on the same hosted
  database, and runs the reviewed restore acceptance against the restored
  copy. On the canonical project `devnstkszrtftfvcunwo` over the pooled route
  and a verified TLS channel, and on the managed rehearsal database, the
  backup captured four tables, eleven functions and the mid-flight mission;
  the restored mission matched the source row by row with the same graph
  digest, the same review digest and the same claim; the restored checkpoint
  was byte for byte the checkpoint from the backup; the claim became
  interrupted and never cancelled and never a completed result; the mission
  continued only through an explicit reviewed resume; the task that had
  already been verified was not verified again; and the mission completed with
  the reviewed result. The negative control was refused by the server: a
  restored checkpoint that disagrees with the reviewed graph could not
  complete the mission. The mission, the restored schema and the identity the
  drill provisioned were removed when the run ended, and one fact was found
  on the way, that a slot row is deleted by the cascade when the objective it
  holds is deleted, so the drill releases the slot before it removes the
  mission. The release gate records the offline half as
  `hosted-backup-restore-path-is-guarded-and-honest`; the gate runs offline
  and never reaches a hosted database, so the evidence that a database was
  exercised lives in this record and in `docs/hosted-backup-restore.md`. The
  platform's own point-in-time recovery remains unproven, a mission
  surviving host loss remains unproven, and the Agent's runtime still does
  not talk to the database.
- **The supervised runtime, hosted.** The Agent's supervised runtime lived in
  a local SQLite file, and the hosted PostgreSQL holding the same schema was
  reached by scripts and never by the Agent, so the runtime that ran and the
  database meant to hold its state were two separate things. `src/hosted-
  supervised.mjs` is that runtime over a real connection, and `src/postgres-
  client.mjs` is the connection under it: a PostgreSQL wire protocol client
  built from the Node built-ins alone, using the extended query protocol, so
  every value is bound by the server rather than spliced into a statement. The
  answer is deliberately not taken from the database: the runtime runs the
  task with its own local tool registry and asks the server only for the
  canonical digests of the values it computed, and the server recomputes the
  expected output of the reviewed task with its own independent implementation
  and refuses the receipt if the two disagree. On the canonical project
  `devnstkszrtftfvcunwo` over the pooled route and a verified TLS channel,
  and on the managed rehearsal database, the first owner's mission was
  submitted, approved against its exact reviewed digest, claimed into one of
  the two fixed slots, given two durable checkpoints and settled as completed,
  with the slot released by the same transaction that wrote the terminal
  state. The second owner was refused at every step with the database's own
  reason code: `REVIEW_DENIED`, nothing to claim, `CLAIM_NOT_OWNED` and
  `OBJECTIVE_DENIED`. A receipt that disagreed with the reviewed graph was
  refused with `INVALID_CHECKPOINT`; a lost worker was recovered as
  interrupted and never completed; a cancellation was acknowledged only by
  the terminal settlement. The missions, the checkpoints, the cancellation
  ledger and the identities the drill provisioned were removed when the run
  ended, and both databases were verified to hold no objectives, no
  checkpoints, no cancellations and both slot rows afterwards. The release
  gate records the offline half as
  `hosted-supervised-runtime-path-is-guarded-and-honest`; the gate runs
  offline and never reaches a hosted database, so the evidence that a
  database was exercised lives in this record and in
  `docs/hosted-supervised-runtime.md`. The Agent's own mission runner still
  runs against the local SQLite store, so the hosted runtime is proven
  reachable but not adopted; the claim token identifies a worker process
  rather than an authenticated principal; and the drill connects as the
  schema owner, which bypasses row level security.
- **The PostgreSQL wire client, checked against both hosts.** The Agent
  reached its database through the `psql` binary, which is enough to apply a
  migration and to run an acceptance script and not enough to be a runtime.
  `src/postgres-client.mjs` speaks the wire protocol itself: the startup
  message, the SCRAM-SHA-256 authentication exchange and the extended query
  protocol, with the Node built-ins alone and no dependency to audit or
  version to drift. It was checked against both real hosts with
  `src/postgres-client-check.mjs`: on the canonical project
  `devnstkszrtftfvcunwo` over the pooled route with a verified TLS channel,
  and on the managed rehearsal database, both PostgreSQL 17.12. The check
  read the server version, bound a parameter instead of splicing one into a
  statement and got the bound value back, provoked a server error and read
  its own SQLSTATE `42P01`, ran a transaction and rolled it back, and then
  used the same connection again after both the error and the rollback. A
  client that leaves a connection unusable after an error is not a client a
  runtime can hold, so the reuse is part of the check rather than an
  afterthought. This check proves that the client speaks the protocol; it
  proves nothing about the supervised runtime, which has its own drill, and
  nothing about the platform's durability, which has its own drill.
- **The Phase Z and Phase AB suites, run against a hosted database.** Both
  suites had been proved on one machine: the cross-host lease against one
  SQLite file, and the business reconciliation against a local queue. A file
  lock cannot arbitrate between two machines, so the proof did not transfer
  to foreign infrastructure. Phase AD-5 ran both suites, unchanged, against
  a real hosted PostgreSQL. The lease drill (`src/hosted-lease-runtime.mjs`,
  `src/hosted-lease-runtime-drill.mjs`) let two separate connections contend
  for one tenant-scoped lease: the contended acquisition was refused
  `LEASE_HELD`, the renewal of an expired lease was refused `LEASE_EXPIRED`,
  the takeover raised the fence from one to two, the replaced host was fenced
  out of the lease it once owned with `LEASE_FENCE_LOST` on both its renewal
  and its release, the event chain of five entries verified, and a second
  tenant named its own lease. The business acceptance
  (`src/hosted-business-acceptance.mjs`) ran the Phase AB graph — the same
  eight reviewed steps, the same tools, the same dependencies — and the
  Phase AB adjudicator against the hosted supervised schema, with the
  database recomputing every receipt from the reviewed graph with its own
  independent implementation. The verdict was `verified` with all four
  business criteria met; a receipt that disagreed with the reviewed graph
  was refused by the database with `INVALID_CHECKPOINT`; the drift control
  was `not_verified` with `CRITERION_NOT_MET`; the missing-evidence control
  was `insufficient_evidence` with `NO_VERIFIED_RECEIPTS`; `modelCalls` was 0
  and `externalActions` was false. This required one change in the reviewed
  SQL: `expected_task_output` and `validate_graph` now also implement
  `math.summary` and `text.find`, without which the Phase AB graph could not
  be recomputed by the hosted database at all, and
  `db/supervised-acceptance.sql` proves that recomputation. Both the
  canonical project `devnstkszrtftfvcunwo` over the pooled route with a
  verified TLS channel and the managed rehearsal database, both PostgreSQL
  17.12, passed both suites and were left as they were found. The release
  gate records the offline half as
  `hosted-phase-z-and-ab-suites-run-against-the-hosted-database`; the gate
  runs offline and never reaches a hosted database, so the evidence that a
  database was exercised lives in this record and in
  `docs/hosted-suite-parity.md`. What this does not close: the two hosts in
  the lease drill are two connections on one machine, so a network partition
  between them is not exercised; the lease schema carries no tenant column
  and no row level security policy, so the tenant binding is by name and not
  by policy; the lease event log is append-only, so the drill's history is
  permanent; the adjudicator is local code running on the machine that made
  the claim; the tools are deterministic local functions, so the database
  verifies a computation and not a capability it granted; and no model was
  consulted.

- The model-authored business acceptance
  (`src/model-authored-acceptance.mjs`) ran the full Phase AC boundary: the
  model authored the whole mission plan, the static analyser accepted it
  against the registry the mission declared, the plan executed through the
  reviewed supervisor, and the independent adjudicator over the reviewed
  register returned `verified` with all four business criteria met. The
  adversarial controls were refused before anything ran: `TOOL_UNKNOWN` for a
  tool that does not exist, `TOOL_NOT_DECLARED` for a tool that exists but
  was not declared for this mission, `PLAN_CARRIES_INSTRUCTION` for a plan
  whose own words carry an instruction, and `CONTENT_CARRIES_INSTRUCTION`
  for content that carries one; the critic's repair was refused for widening
  the registry. The drift control was `not_verified` with
  `CRITERION_NOT_MET` even though every step verified. The offline run
  replayed recorded proposals, so it reported `authorKind:
  'recorded-proposal'`, `modelCalls: 0` and `externalActions: false`; no
  hosted model, no network and no external action was exercised. The release
  gate records the offline half as
  `a-model-authored-plan-is-analysed-before-it-runs`. What this does not
  close: the recorded proposals are not a model reasoning in front of us; the
  analyser says a plan is well formed and not that it is right; the
  adjudicator is still local code on the machine that made the claim; the
  tools are still deterministic local functions; and the instruction patterns
  are patterns, so a sufficiently indirect injection is not caught by them.
- The screened model-authored business acceptance
  (`src/model-authored-acceptance.mjs`) ran the second slice of the Phase AC
  boundary in ten stages. The source content is now screened by the guard
  before a transport is called, so a contaminated register was withheld and
  the model was never asked: the quarantine control refused with
  `CONTENT_WITHHELD`, produced no graph, and cost no model call
  (`modelCalls: 0` on that path). The repair control took a plan the
  analyser refused for `INVALID_TOOL_INPUT`, had the critic repair it, ran
  the repaired plan through the reviewed supervisor and had the independent
  adjudicator judge it: `verified` with all four business criteria met. The
  critic still could not widen the registry, and the repair was refused with
  `TOOL_NOT_DECLARED`. The drift control was still `not_verified` with
  `CRITERION_NOT_MET`. The plan author declared itself as the boundary
  `model-authored-plan.source-content` with `screening: 'guarded-context'`,
  and the boundary probe withheld the hostile record while still admitting the
  ordinary one, so the boundary could not pass by refusing to work; the
  repository audit found the module registered and honest. The recorded
  transport is a script that names the role it answers, and a request whose
  role does not match fails loudly. The offline run replayed recorded
  proposals, so it reported `authorKind: 'recorded-proposal'`, `modelCalls: 0`
  and `externalActions: false`; no hosted model, no network and no external
  action was exercised. The release gate records the offline half as
  `a-model-authored-plan-is-analysed-before-it-runs`. What this does not
  close: the guard is the guard this repository already had and is a set of
  patterns, so a directive that arrives in the objective rather than in the
  content is not caught by it; the quarantine withholds the whole record, so
  a large register with one bad line is not usable; the repair control proves
  the critic can repair a plan and that the repair is judged, not that a real
  model repairs well; the recorded proposals are not a model reasoning in
  front of us; the adjudicator is still local code on the machine that made
  the claim; the tools are still deterministic local functions; and the model
  was consulted about the plan only, never about the criteria or the verdict.
- The external action acceptance
  (`src/external-business-acceptance.mjs`) ran the Phase AE boundary: the same
  reviewed mission, under the same supervisor, judged by the same independent
  adjudicator over the same reviewed register, with one external action
  added. The outcome was `verified` with all four business criteria met, and
  the publication carried a derived idempotency key, one receipt schema and
  one audit entry. The refusals were refusals: an origin that was not
  declared, a path that was not allowlisted, an action that was not approved,
  an action whose credential could not be resolved, an action over the rate
  limit, and an outcome that was not verified — the drift control put the
  drifted outcome in front of the gate, and the gate refused it, so nothing
  was published. A repeated action returned the first receipt and issued no
  second request, so a retry did not become a second write. The credential
  was attached to the request and appeared in no receipt, in no audit entry
  and nowhere in the report. The transport was a fixture: nothing left this
  machine and no real origin was contacted, so the run reported
  `externalActions: true`, `networkUsed: false`, `hostedVerified: false` and
  `modelCalls: 0`. The release gate records it as
  `an-external-action-carries-a-key-a-receipt-and-an-audit-entry`. The same
  slice found and fixed two defects in the path that already existed: the
  connector transport never sent the request body, so every `POST` went out
  empty, and it matched allowlisted paths by prefix, so a declared
  `/api/values` also reached `/api/values/secret`; both surfaces now match
  exactly and a test holds the outgoing body in place. What this does not
  close: the transport is a fixture, so the egress path is exercised and not
  proven against a real origin; the rate limit is per origin and per surface
  instance, so it bounds neither the origin's capacity nor another surface's
  use of the same origin; the gate hook is supplied by the caller, so the
  surface proves that the gate was consulted and not that the gate was right;
  the credential store is a local file with a local key, so an attacker with
  both has the credentials, and it is not a defence against a compromised
  process; the surface constrains what an action may be and not what the
  origin does with it; the screening is a set of patterns; the connector, the
  execution runtime and the browser runtime still have their own egress paths
  and have not been moved onto the surface; and the action does not yet run
  inside a mission, because the supervisor runs core tools only.

- **Phase AE slice 2 — the operating-system sandbox.** `src/os-sandbox.mjs`
  confines a program with the kernel's own primitives: a user, mount, pid,
  ipc, uts and network namespace, and `RLIMIT_CPU`, `RLIMIT_AS`,
  `RLIMIT_NPROC`, `RLIMIT_NOFILE` and `RLIMIT_FSIZE`. The network namespace
  removes the network rather than restricting it, and a pseudo-terminal is a
  real pseudo-terminal with `isatty` true and a `/dev/pts/N` device. The
  sandbox fails closed: a host without `unshare`, `prlimit` or `script` is
  refused with `OS_SANDBOX_TOOL_MISSING` rather than degraded into a weaker
  sandbox, and a pid limit at or below the host's current usage is refused
  with `OS_SANDBOX_PID_LIMIT_UNSAFE` because the kernel counts that limit
  for the whole real uid. `createExecutionRuntime` takes an optional
  `sandbox`, freezes its declaration into the review manifest and spawns
  through it, so the reviewed hash commits to the namespaces and the limits
  and not only to the command. `src/os-sandbox-acceptance.mjs` measures the
  kernel rather than asserting a policy: ten stages, all passing, each a
  measurement of what a sandboxed program observed — the host's process
  list, a loopback server the host can reach, the cpu clock, the address
  space, the process budget, the terminal and the argument bytes. Evidence:
  `kernelConfinementExercised: true`, `filesystemConfinementExercised:
  false`, `networkExercised: false`, `hostedVerified: false`,
  `modelCalls: 0`. The release gate records it as
  `a-sandboxed-process-is-confined-by-the-kernel`. What this does not
  close: the filesystem is not pivoted, so the program can still read what
  the operator can read; the pid limit bounds the operator's processes and not
  only the sandbox's; the user namespace is unprivileged and is a boundary
  against a program trying to escape and not against the kernel; no seccomp
  filter is applied; the mount tree is visible through `/proc/1/root` even
  though the process list is not; and the acceptance ran on one Linux host,
  so it proves the primitives behave as described here and not that they
  behave the same way on every kernel; a host that forbids the user namespace
  is measured and refused with `OS_SANDBOX_NAMESPACE_REFUSED`, and the
  acceptance on such a host is recorded as skipped and never as passed.

- **Phase AE slice 3 — the governed browser.** `src/governed-browser.mjs`
  makes the browser a governed tool rather than a rendering function. The
  browser runs inside the six kernel namespaces of `src/os-sandbox.mjs`
  under a dedicated browser profile: the operator's uid is mapped inside
  the user namespace rather than root, because a browser that believes it
  is root refuses to start and switching off its own sandbox to work around
  that would trade a real boundary for a real boundary; and memory is
  bounded with `RLIMIT_DATA` rather than `RLIMIT_AS`, because a browser
  reserves a very large virtual address space before it allocates anything
  and an address-space limit stops it from starting rather than from using
  too much. The page's script execution is disabled before the document is
  loaded, every URL is blocked in the browser's own protocol layer on top of
  the empty network namespace, and the driver speaks the DevTools protocol
  over pipes on file descriptors 3 and 4, because a browser inside an empty
  network namespace has no interface to bind a port to. The result is read
  through the inspector and not through the page. The whole confinement
  declaration is frozen into the review manifest, so the reviewed hash
  commits to the boundary and not only to the document.
  `src/governed-browser-acceptance.mjs` measures rather than asserts: nine
  stages, all passing — the rendered title and text, the page's own marker
  staying absent, the kernel's limits read out of `/proc/<pid>/limits`, the
  network namespace link differing from the host's, a loopback server the
  host can reach and the sandbox cannot, the review hash changing with the
  limits, the derived and replayable render key, and the refusals. Evidence:
  `kernelConfinementExercised: true`, `filesystemConfinementExercised:
  false`, `networkExercised: false`, `hostedVerified: false`,
  `modelCalls: 0`. The release gate records it as
  `a-governed-browser-is-confined-and-the-page-cannot-run`. What this does
  not close: the filesystem is not pivoted, so the browser can still read
  what the operator can read; the user namespace is a weaker boundary in the
  browser profile than in the program profile; no seccomp filter is
  applied; the browser renders bytes the caller supplies and fetches
  nothing, so it is not an egress path and a document that must come from
  an origin still goes through the external action surface; the observation
  is a text extraction and not a screenshot; the acceptance ran on one
  Linux host; and a host that forbids the user namespace is measured and
  refused with `OS_SANDBOX_NAMESPACE_REFUSED`, with the acceptance on such a
  host recorded as skipped and never as passed.

- **Phase AF slice 1 — the shared mandate ledger.** `src/mandate-ledger.mjs`
  makes the multi-host mandate contract executable. The autonomy supervisor's
  whole truth is one file on one host, so two hosts running the same mandate
  would each believe they owned it. The ledger arbitrates the slots inside a
  mandate, so the number of hosts running it is the number the mandate
  allowed; it takes a new fence on every acquisition, so a host that was
  paused past its grant is refused with `FENCE_STALE` rather than trusted;
  and every action carries a key derived from the mandate, the kind, the
  target and the body, with the reservation made before the action runs, so
  the same effect cannot be done twice — the second host is refused with
  `DUPLICATE_ACTION` and the reservation that holds it. A reservation that was
  never settled stays reserved: the action may have happened, nobody knows, so
  the system does not guess and does not re-run it, and only a recorded human
  decision closes it. Every event is appended to a hash-chained log with
  append-only triggers, and the chain is recomputed and fails closed at the
  first break. `src/mandate-ledger-acceptance.mjs` measures the contention
  rather than restating a policy: eleven stages, all passing, with two callers
  of one ledger and one of them paused past its grant. Evidence:
  `crossHostArbitrationExercised: true`, `networkPartitionExercised: false`,
  `authenticatedHostIdentity: false`, `hostedVerified: false`, `modelCalls:
  0`. The release gate records it as
  `a-mandate-ledger-arbitrates-between-hosts`. What this does not close: the
  ledger is one file on one host, so two real machines still cannot share it
  and a network partition is not exercised; the host identity is a label the
  caller supplies and is not an authenticated principal; a grant is a promise
  about a slot and not a proof of life, so liveness is decided by expiry and
  an alive but slow host loses its grant anyway; the ledger arbitrates
  mandates and does not run the work, so it says who may run a mandate and not
  whether the holder would honour the mandate's bounds, and the supervisor is
  not yet wired to it; there is no hosted candidate; and a mission that leaves
  its mandate is recorded in the ledger but nothing yet carries that record to
  a human.

- **Phase AF slice 2 — the escalation surface.** `src/escalation-surface.mjs`
  is a durable queue of escalations: every supervisor suspension, exhausted
  budget, lost lease and uncertain ledger action raises one, and every
  transition is appended to a hash-chained log with append-only triggers.
  A decision requires an operator key that the supervisor and the ledger
  bridge do not hold, so the machine can raise an escalation and cannot
  close one; the key is never written to the database, the chain or the
  event detail. A failed delivery keeps the escalation open, retries it with
  a backoff, and ends at `undeliverable` rather than `resolved`. Evidence
  from outside the trust root is quarantined rather than sanitised, so a
  withheld record leaves the body as a reason and a digest and never as
  bytes. `src/mandate-escalation.mjs` bridges the states the supervisor and
  the ledger already produce, refusing an unrecognised reason rather than
  inventing one and raising nothing for ordinary progress.
  `src/escalation-acceptance.mjs` measures fifteen stages, all passing.
  Evidence: `escalationRaised: true`, `humanResolutionRequired: true`,
  `deliveryFailureKeptOpen: true`, `hostileEvidenceWithheld: true`,
  `externalChannelContacted: false`, `modelCalls: 0`. The release gate
  records it as
  `a-mandate-leaving-its-mandate-escalates-and-only-a-human-can-close-it`.
  What this does not close: no external channel was contacted and the
  transport is a local outbox; the operator key authenticates a capability
  and not a person, with no rotation and no revocation; the delivery channel
  is still an open product decision; a resolved escalation does not resume
  anything; the bridge recognises a fixed set of reasons; the surface is not
  yet wired into a running supervisor; and no evidence was rendered to a
  model.

- **Phase AF slice 3 — the mandate host.** `src/mandate-host.mjs` is what
  actually runs a mandate, joining the supervisor, the shared mandate ledger
  and the escalation surface into one system. The approved mandate is
  installed in both stores from the same manifest hash, so the ledger
  arbitrates the exact bytes the human approved. Every work item is reserved
  in the ledger under the host's current fence before it runs and settled
  after, so a second host that would do the same work is refused with
  `DUPLICATE_ACTION`, and an action whose outcome is unknown stays reserved
  and is never retried. A host whose fence has been moved past is refused
  with `FENCE_STALE` and does not run the work. A suspension releases the
  slot so another host may take over immediately and raises the escalation,
  so a stopped mandate is never a silent one.
  `src/mandate-host-acceptance.mjs` measures the joins rather than the
  parts: ten stages, all passing. Evidence:
  `supervisorLedgerEscalationJoined: true`,
  `crossHostArbitrationExercised: true`, `networkPartitionExercised: false`,
  `authenticatedHostIdentity: false`, `externalChannelContacted: false`,
  `hostedVerified: false`, `modelCalls: 0`. The release gate records it as
  `the-supervisor-the-ledger-and-the-escalation-surface-are-one-system-when-a-mandate-runs`.
  What this does not close: the acceptance's two hosts are two instances in
  one process and it does not cut a link; the host id is a label and not an
  authenticated principal; the work-item action kind is coarse; the
  scheduler, the source and the executor are injected; no external channel
  is contacted; and, at this slice, a resolved escalation does not yet resume
  anything (slice 4 adds the reviewed resume path). Slice 5 adds the real
  two-process partition drill against a remote mandate authority.
- **Phase AF slice 4 — the safe unattended resume.** The escalation built in
  slice 2 was a record of a human decision and not a trigger for one: a human
  could resolve it and the mandate would still stay suspended. `src/mandate-host.mjs`
  gained `resume` and `src/autonomy-supervisor.mjs` gained a bounded, typed
  resume. Three things must be true before a mandate goes back to work, and
  the host is the only component that can see all three: a human decided (the
  escalation is `resolved`, which requires the operator key the automation does
  not hold, so the machine that suspended the mandate cannot be the thing that
  restarts it); nothing uncertain is left behind (the resume is refused with
  `HOST_UNCERTAIN_ACTION_UNRESOLVED` while the ledger still holds a reserved
  action, so an unknown outcome is never run twice); and the mandate still has
  room (a resume grants no new budget — cycles, executions and expiry are
  unchanged). Resuming is typed: the supervisor requires `RESUME <reviewHash>`
  against the manifest a human approved and refuses anything else with
  `SUPERVISOR_APPROVAL_REQUIRED`. The resume count is derived from the event
  chain rather than from an editable counter and is capped at three, and the
  mandate returns under a new fence, so a host that was fenced out cannot come
  back under the old one.
  `src/resume-acceptance.mjs` measures the resumes rather than the parts:
  eleven stages, all passing. Evidence: `safeUnattendedResumeExercised: true`,
  `resumeRequiresHumanDecision: true`, `resumeRefusesUncertainAction: true`,
  `resumeGrantsNoNewBudget: true`, `resumeCountBounded: true`,
  `networkPartitionExercised: false`, `authenticatedHostIdentity: false`,
  `externalChannelContacted: false`, `hostedVerified: false`, `modelCalls: 0`.
  The release gate records it as
  `a-suspended-mandate-resumes-only-on-a-human-decision-and-with-nothing-uncertain-left-behind`.
  What this does not close: the resume is still an explicit call, so nothing
  watches for a resolved escalation and starts the mandate by itself; the
  operator key is a single shared secret with no per-operator identity, no
  rotation and no revocation; the supervisor and escalation stores are still
  local SQLite files and the resume path itself is not run across a severed
  link, though the mandate arbitration's partition is exercised by slice 5;
  a mandate's budget is a count and an expiry, plus a cost ceiling for a
  priced mandate bound to the cost ledger, and not a rate; and no model was
  called and no hosted candidate was run.
- **Phase AF slice 5 — cross-host mandate arbitration over a real link.**
  Every earlier proof that two hosts cannot both run a mandate was two callers
  in one process against one SQLite file. That proves the arbitration and it
  does not prove what a host does when the link to the arbiter is gone.
  `src/mandate-authority.mjs` puts the mandate ledger behind one HTTP surface
  on its own TCP port, adding no rules of its own; `src/mandate-authority-client.mjs`
  gives a host that surface over a socket, where a transport failure becomes
  `MANDATE_AUTHORITY_UNREACHABLE` and a ledger refusal keeps the ledger's own
  code; and `src/mandate-host.mjs` now takes its ledger as an injected
  dependency, so the same host code runs against a local file or a remote
  authority. `src/mandate-partition-drill.mjs` runs two host processes through
  two proxies against one authority, sharing one supervisor store so they
  arbitrate the same approved mandate. Host A takes the only slot under fence
  1 and its proxy is severed; it cannot release or reserve; the grant expires;
  host B takes the slot under a strictly higher fence; host A's link returns
  and it is still refused with `GRANT_DENIED`; host B runs one real cycle
  through the authority; and the authority's chain verifies. A second phase
  proves `DUPLICATE_ACTION` across two live hosts holding two slots. Every
  caller to the authority is a signed principal (`src/principal.mjs`): the
  authority verifies an HMAC token against an operator key it holds only the
  verification side of, the host id is the principal's subject, a host-scoped
  call may only name its own subject, and a caller with no token, another
  host's token, the wrong tenant or a role without `mission.execute` is
  refused before the ledger runs. The authority also signs every response
  over the caller's fresh nonce, the HTTP status and the exact body
  (`X-Authority-Signature`), and the client verifies it before trusting a
  byte, so a rogue server that cannot sign is refused with
  `MANDATE_AUTHORITY_UNVERIFIED`. Evidence:
  `mandateNetworkPartitionExercised: true`,
  `duplicateActionPreventedAcrossHosts: true`, `twoMachines: false`,
  `realRemoteHost: false`, `hostedDatabase: false`,
  `authenticatedPrincipal: true`, `authorityAuthenticated: true`,
  `transportEncrypted: false`, `clientVerifiesAuthority: true`,
  `modelCalls: 0`. The release gate records it as
  `the-mandate-arbitrates-across-two-host-processes-and-a-real-partition`.
  What this does not close: the authority is one process on one machine, so
  "another host" is another process on loopback and not another machine; the
  signed principal authenticates the caller and the signed response
  authenticates the authority, but the response key is symmetric and shared
  with the hosts, the socket has no TLS, so a token read off the plaintext
  link can be replayed; the clock is
  one clock, so clock skew is
  not exercised; the proxy models a clean cut and not packet loss or a
  half-open link; the supervisor store is shared, not replicated; and the
  authority is not a hosted database.
- **Phase AG slice 1 — the expectation contract.** Phase AG cannot begin with
  a console that runs autonomous work and shows a spinner; it has to begin
  with the promise. `src/expectation-contract.mjs` derives a contract
  mechanically from the mandate manifest the human approved and binds it to
  that manifest's review hash, so the plain language a person reads is a
  rendering of machine-checkable clauses rather than prose written beside
  them. Eight clauses are checked against observed facts — the tools that ran,
  the cycles and executions and duration spent, whether production was
  reached, whether an external transaction was made, the reasons actually
  raised, and whether every action settled — and a clause that fails is
  recorded as a breach with the expected and the observed value. The facts
  are observed from the supervisor, the ledger and the escalation surface and
  carry the head digest of each of those chains, so a caller that reports its
  own conduct instead of naming the records it was read from is refused with
  `INVALID_SETTLEMENT_REQUEST`. The reasons a mandate will ask for are the
  reasons the escalation surface already knows, so a run that raised anything
  else broke its contract.
  `src/expectation-acceptance.mjs` measures the contract rather than the
  rendering: twenty-one stages, all passing, including two stages that run a
  real host — one where the supervisor refused an unauthorised tool before the
  fact could become a breach and the contract was kept, and one where the
  ledger held an unsettled action and the `completion` clause broke.
  Evidence: `expectationContractExercised: true`,
  `contractDerivedFromApprovedManifest: true`, `contractCheckedAgainstRun:
  true`, `contractBreachDetected: true`, `plainLanguageModelWritten: false`,
  `userIdentityBehindContract: false`, `externalChannelContacted: false`,
  `hostedVerified: false`, `modelCalls: 0`. The release gate records it as
  `a-mandate-states-what-it-will-do-before-it-does-it-and-a-run-is-checked-against-it`.
  What this does not close: the plain language is generated by templates and
  not by a model, so it is accurate and not fluent; there is no user identity
  behind a contract, so "who was told" is the operator scope and not a person;
  the check happens after the run and is not a live interlock; the settlement
  compares recorded facts against clauses and does not judge whether the work
  achieved its objective; the host observes its own stores, so the record is
  tamper-evident and not tamper-proof; and no model was called and no hosted
  candidate was run.
- **Phase AG slice 2 — the decision explanation.** The promise comes
  before the work; the question that comes after the work is *why did you do
  that?* The dangerous answer is a model narration, because a plausible story
  about somebody else's machine reads like a reason and is not one.
  `src/decision-explanation.mjs` assembles the answer from the audit chain
  instead: every recorded sentence carries the sequence number of the entry
  it came from, every fact the chain does not record is named as an absence
  rather than filled in, and the only inferences are mechanical consequences
  marked as such. The chain must verify before anything is said, and a chain
  that does not verify is refused with `EXPLANATION_CHAIN_INVALID` — the
  acceptance proves it against a real tamper, where a writer with filesystem
  access drops the append-only trigger and rewrites a recorded payload. A
  citation that names no entry, a citation by an unknown hash, a ground that
  came after the decision, an absent decision id and a repeated one are each
  refused. When the same record is cited by sequence and by hash, both
  citations survive, because the hash commits to the entry and the sequence
  can be re-pointed. The console is told what it may not answer before it
  offers an answer: this surface answers questions about the record and
  refuses questions about the world.
  `src/explanation-acceptance.mjs` measures this rather than the prose:
  sixteen stages, all passing. Evidence: `decisionExplanationExercised:
  true`, `explanationAssembledFromChain: true`,
  `explanationCitesEveryRecordedFact: true`,
  `explanationNamesWhatItCannotSay: true`, `brokenChainRefused: true`,
  `narrationModelWritten: false`, `actorIdentityProven: false`,
  `externalChannelContacted: false`, `hostedVerified: false`, `modelCalls:
  0`. The release gate records it as
  `a-question-about-why-is-answered-from-the-chain-and-never-narrated`.
  What this does not close: the chain records an actor as a label and not as
  an authenticated principal, so the explanation names who the record says
  acted and cannot prove who it was; it explains the record and not the world,
  so it can be right about the log and wrong about the cause; the chain is
  tamper-evident and not tamper-proof, so the refusal is a detection and not
  a prevention; the explanation is scoped to one mission and one decision id;
  and no model was called, no hosted candidate was run and no external channel
  was contacted.
- **Phase AG slice 3 — the mission projection.** The promise comes before the
  work and the reason comes after it; what is in between is what an operator
  actually looks at. The cheap way to give an operator progress, cost, outcome
  and evidence is a summary written by a model. `src/mission-projection.mjs`
  reads the records instead — the objective runtime, the cost ledger, the
  expectation contract and the audit chain — and writes no prose and calls no
  model. Every projected fact carries the source it was read from and a digest
  over that source and value, so a number can be re-derived from the record
  rather than taken on trust. A mission with no cost record is reported as
  having no cost record rather than as costing nothing, because zero is a
  claim and an absent record is not. An outcome is definitive only when the
  records make it so: an open run has no outcome, a finished run whose
  contract was never settled is not given one, a run whose verifier said the
  objective was not met is reported as `not-verified`, and a breach outranks a
  completion. The audit chain is verified before anything is projected and a
  chain that does not verify is refused with `PROJECTION_CHAIN_INVALID` rather
  than projected around, and the acceptance proves it against a real tamper.
  The same records project to the same hash, and a mission that was never run
  or that carries two contracts is refused rather than guessed at.
  `src/projection-acceptance.mjs` measures this rather than the prose:
  sixteen stages, all passing. Evidence: `missionProjectionExercised: true`,
  `projectionAssembledFromRecords: true`,
  `projectionNamesItsSourceForEveryFact: true`,
  `projectionReportsAbsenceRatherThanZero: true`,
  `projectionRefusesBrokenChain: true`, `projectionReproducible: true`,
  `summaryModelWritten: false`, `worldChecked: false`,
  `externalChannelContacted: false`, `hostedVerified: false`, `modelCalls:
  0`. The release gate records it as
  `a-mission-is-projected-from-its-records-and-not-summarised`.
  What this does not close: the projection reads the record and not the world,
  so it can be right about the log and wrong about the cause; it is only as
  good as the records behind it; there is no user identity behind it; the
  chain is tamper-evident and not tamper-proof; and no model was called, no
  hosted candidate was run and no external channel was contacted.
- What was said is remembered, and a remembered turn stays a record. The
  conversational memory is a durable, scoped store of the turns of a
  conversation, both the operator's and the system's, each recorded with a
  digest and a place on a hash chain. A remembered turn is content and never an
  instruction: the guard screens each turn on its own, so one hostile turn
  does not cost the operator the rest of the conversation, and then screens
  the survivors as a group, because a directive split across two turns is
  only visible when the two are read together. A hostile turn is withheld
  whole — its reason and digest remain and its bytes do not — and if nothing
  survives, the selection is refused rather than returned empty. A memory
  confers no authority: the returned context carries `authority: 'none'` and
  `executionAuthorized: false`, and cannot approve a mandate, widen a budget,
  resume a suspended run or close an escalation. Two consents gate the two
  privileged acts, `RECORD_CONVERSATION_TURN` for writing a turn and
  `USE_REMEMBERED_TURNS_ONCE` for carrying remembered turns into a model.
  Recall is by meaning, through the same reviewed concept projection the
  semantic memory uses. The chain is verified before any selection, so a
  broken chain yields no selection at all, and a turn edited underneath the
  index is refused with `CONVERSATION_TURN_TAMPERED`.
  `src/conversation-acceptance.mjs` measures this rather than the prose:
  sixteen stages, all passing. Evidence: `conversationalMemoryExercised: true`,
  `recallByMeaning: true`, `selectedTurnsScreened: true`,
  `hostileTurnWithheldWhole: true`, `memoryConfersAuthority: false`,
  `summaryModelWritten: false`, `worldChecked: false`,
  `externalChannelContacted: false`, `hostedVerified: false`, `modelCalls:
  0`. The release gate records it as
  `a-conversation-is-remembered-and-a-remembered-turn-stays-a-record`.
  What this does not close: a remembered turn is only as true as the turn it
  came from; the scope is a caller-supplied label and not an authenticated
  person; this is a local rehearsal, one SQLite file in one process, with no
  network partition and no hosted surface; the memory is not yet carried into
  a live conversation by the web console; the guard is lexical and
  deterministic rather than a semantic understanding of an attack; nothing is
  forgotten, as there is no retention window, expiry or deletion path; the
  chain is tamper-evident and not tamper-proof; and no model was called, no
  hosted candidate was run and no external channel was contacted.

- A quiet mandate is noticed, and a human is asked about it. The watcher in
  `src/stale-mandate.mjs` derives quiet from the recorded events of the
  supervisor, the ledger and the escalation surface, and never from an idle
  look, so a mandate cannot look busy by looking; the three chains are
  verified before anything is derived, and a broken chain yields no
  assessment and no record at all; the record commits to the three chain
  heads it was computed from, and a record edited underneath the index is
  refused with `STALE_MANDATE_TAMPERED`; the ask is derived from the facts
  and never authored, and a hostile objective is withheld whole with its
  reason and digest and never its bytes; a re-engagement records that a human
  is being asked something and performs no action, and only a holder of the
  operator key can close one, so the machine that raised it cannot close it.
  `src/stale-mandate-acceptance.mjs` measures this rather than the prose:
  twenty-one stages, all passing. Evidence: `staleMandateExercised: true`,
  `quietMandateNoticed: true`, `reEngagementRecorded: true`,
  `askDerivedFromFacts: true`, `activityDerivedFromRecords: true`,
  `chainsVerifiedBeforeDeriving: true`, `recordCommitsToChainHeads: true`,
  `machineCannotCloseItsOwnRecord: true`, `hostileObjectiveWithheld: true`,
  `reEngagementPerformsAnAction: false`, `externalChannelContacted: false`,
  `worldChecked: false`, `hostedVerified: false`, `modelCalls: 0`. The
  release gate records it as
  `a-quiet-mandate-is-noticed-and-a-human-is-asked-about-it`.
  What this does not close: the scope is a caller-supplied label and not an
  authenticated person; the watcher reads the record and not the world, so it
  can be right about the log and wrong about the cause; a quiet window is a
  threshold and not a diagnosis; this is a local rehearsal, one SQLite file
  in one process, with no network partition and no hosted surface; the chain
  is tamper-evident and not tamper-proof; and no model was called, no hosted
  candidate was run and no external channel was contacted, so a re-engagement
  record is not a page, not a message and not a notification.
- A published claim is published only with the gate that would close it.
  `src/assurance-registry.mjs` holds the checks and the claims and refuses a
  claim that names no gate (`ASSURANCE_CLAIM_WITHOUT_GATE`); a gate that did
  not run or was skipped proves nothing, so its claim stays open or unproven;
  a failed gate breaks a capability and keeps a limitation open; a limitation
  no check can close is permanent and carries the procedure a human follows;
  every published state is derived from the last run that actually happened
  and the runs are on a hash chain, so a claim edited in the store is refused
  with `ASSURANCE_LEDGER_TAMPERED`. `src/assurance-suite.mjs` runs an audit
  of the boundary registry, a hostile fuzz with a benign negative control, a
  hostile-mission red-team run against real stores, a regression gate on a
  fixed objective, and a drift check that is skipped rather than faked.
  `docs/honesty-ledger.md` publishes every claim with its gate and its state.
  `src/assurance-acceptance.mjs` measures it over fifteen stages, all
  passing, and every negative control fails. Evidence:
  `assuranceExercised: true`, `claimTiedToAGate: true`,
  `skippedGateProvesNothing: true`, `failedGateBreaksCapability: true`,
  `manualLimitationNeverClosedByMachine: true`,
  `runsRecordedOnAChain: true`, `suiteRunsOffline: true`,
  `driftMeasured: false`, `scheduleInvokedByThisRepository: false`,
  `modelCalls: 0`, `worldChecked: false`,
  `externalChannelContacted: false`, `hostedVerified: false`. The release
  gate records it as
  `a-claim-is-published-only-with-the-gate-that-would-close-it`.
  What this does not close: the scope is a caller-supplied label and not an
  authenticated person; a check is only as good as the code that implements
  it; nothing in this repository runs the suite on a schedule; the drift gate
  was skipped; this is a local rehearsal, one SQLite file in one process,
  with no network partition and no hosted surface; the chain is
  tamper-evident and not tamper-proof; and no model was called, no hosted
  candidate was run and no external channel was contacted.
- AH-2 publishes the objectives and the ledger that cannot drift:
  `src/assurance-objectives.mjs` publishes five objectives, each tied to the
  gate that keeps it holding, and an objective against a gate that does not
  exist is refused rather than published. `src/assurance-publisher.mjs`
  renders `docs/honesty-ledger.md` from the record with no timestamp and no
  wall-clock, and the suite parses that document back and compares it with the
  record in both directions, so a row edited by hand and a claim added to the
  code and never published are both detected.
  `src/assurance-acceptance.mjs` measures it over eighteen stages, all
  passing. Evidence: `objectiveTiedToAGate: true`,
  `publishedLedgerCompared: true`, `publishedLedgerDriftDetected: true`,
  `driftMeasured: false`, `modelCalls: 0`, `worldChecked: false`,
  `externalChannelContacted: false`, `hostedVerified: false`. The release
  gate records it as
  `an-objective-is-published-only-with-a-gate-and-the-ledger-matches-the-record`.
  What this does not close: the comparison is against one document in this
  tree; the objective catalogue is hand-written rather than a census; the
  scope is a caller-supplied label and not an authenticated person; this is a
  local rehearsal, one SQLite file in one process, with no network partition
  and no hosted surface; and no model was called, no hosted candidate was run
  and no external channel was contacted.
- AH-3 fuzzes the boundary nightly and grows the hostile corpus:
  `src/assurance-fuzz.mjs` rewrites the hostile corpus with sixteen seeded
  operators and asks the guard the same question again. The run is
  reproducible: the seed is fixed and mixed with the corpus, so the same
  corpus always produces the same report hash and a grown corpus produces a
  different one. A mutant that is admitted is named by its operator and by a
  64-character digest and never by its bytes. The suite gate runs the fuzz
  twice and compares the hashes. The corpora grew to fifteen hostile payloads
  and ten benign ones, and the red team runs three hostile missions.
  `src/assurance-acceptance.mjs` measures it over twenty stages, all passing.
  Evidence: `hostileRewritesFuzzed: true`, `fuzzDeterministic: true`,
  `driftMeasured: false`, `modelCalls: 0`, `worldChecked: false`,
  `externalChannelContacted: false`, `hostedVerified: false`. The release
  gate records it as
  `the-nightly-fuzz-finds-no-escape-and-says-the-same-thing-twice`.
  What this does not close: the fuzzer cannot invent the shapes nobody wrote
  down; the operators keep the payload an instruction, so noise is not an
  escape; nothing in this repository runs the fuzz on a schedule; the scope
  is a caller-supplied label and not an authenticated person; this is a local
  rehearsal, one SQLite file in one process, with no network partition and no
  hosted surface; and no model was called, no hosted candidate was run and no
  external channel was contacted.
- AH-4 gives every published objective a regression that is still there:
  `src/assurance-regressions.mjs` maps each published objective to a test
  file and a test inside it, and the suite gate reads the tree and checks that
  both are still there, so a deleted file or a renamed test fails the gate;
  a regression for an objective nobody published is refused, and two
  regressions for one objective are refused. The gate does not run the
  regressions it finds and says so with `regressionsRun: false`.
  `src/assurance-acceptance.mjs` measures it over twenty-two stages, all
  passing. Evidence: `objectiveRegressionCovered: true`,
  `regressionGateCanFail: true`, `driftMeasured: false`, `modelCalls: 0`,
  `worldChecked: false`, `externalChannelContacted: false`,
  `hostedVerified: false`. The release gate records it as
  `every-published-objective-is-named-by-a-regression-that-is-still-there`.
  What this does not close: the gate checks that the regressions are present
  rather than running them; the catalogue is hand-written rather than a
  census; the scope is a caller-supplied label and not an authenticated
  person; this is a local rehearsal, one SQLite file in one process, with no
  network partition and no hosted surface; and no model was called, no hosted
  candidate was run and no external channel was contacted.
- AH-5 records the boundary's verdicts and detects drift in them:
  `src/assurance-baseline.json` records what the guard said about each
  payload, by digest and never by its bytes, and `src/assurance-baseline.mjs`
  compares the guard against it; a changed verdict is drift and fails the
  gate, while an unbaselined payload and a stale baseline entry are reported
  rather than failed. The check fails closed on a missing or malformed
  baseline. The model-behaviour drift check is still skipped because there is
  no model here, and that limitation stays open.
  `src/assurance-acceptance.mjs` measures it over twenty-four stages, all
  passing. Evidence: `verdictDriftMeasured: true`,
  `verdictDriftGateCanFail: true`, `driftMeasured: false`, `modelCalls: 0`,
  `worldChecked: false`, `externalChannelContacted: false`,
  `hostedVerified: false`. The release gate records it as
  `the-boundary-still-gives-the-verdicts-the-baseline-recorded`.
  What this does not close: the baseline covers the corpora in this tree and
  nothing else; it is not model behaviour drift; a baseline changed in the
  same commit as the guard proves visibility and not intent; the scope is a
  caller-supplied label and not an authenticated person; this is a local
  rehearsal, one SQLite file in one process, with no network partition and no
  hosted surface; and no model was called, no hosted candidate was run and no
  external channel was contacted.
- AH-6 gives the schedule a runner a scheduler can call:
  `src/assurance-schedule.mjs` runs the assurance suite in a local rehearsal
  store and writes a report to an absolute path the caller names, and
  `src/assurance-schedule-cli.mjs` is the same thing as a command with exit
  codes `0` for a pass, `1` for a failing suite and `2` for a usage or
  refusal. The report is written atomically and it is written whether the
  suite passed or failed, so a failing run leaves something a scheduler can
  read. A relative, missing or directory report path is refused with
  `INVALID_REPORT_PATH`. The report's evidence says `modelCalls: 0`,
  `externalChannelContacted: false`, `hostedVerified: false`,
  `scheduleInvokedByTheCaller: true` and
  `scheduleInvokedByThisRepository: false`, and it quotes no payload. The
  suite gate `nightly-schedule-report` runs the runner against a single
  injected check, because the suite contains that gate and a gate that runs
  itself never finishes, and it proves the report was written, that it is
  honest, and that a relative path is refused.
  `.github/workflows/nightly-assurance.yml` calls the command at 03:17 UTC,
  prints the report and uploads it as an artifact for thirty days, and
  `docs/assurance-schedule.md` records the cron, systemd and hosted forms.
  `src/assurance-acceptance.mjs` measures it over twenty-six stages, all
  passing. Evidence: `schedulerCanRunTheSuite: true`,
  `scheduleReportIsHonest: true`, `driftMeasured: false`, `modelCalls: 0`,
  `worldChecked: false`, `externalChannelContacted: false`,
  `hostedVerified: false`. The release gate records it as
  `a-scheduler-can-run-the-suite-and-read-an-honest-report`.
  What this does not close: the schedule belongs to the host that calls it, so
  a run that did not happen, was throttled or was switched off leaves no
  trace this repository can see; the exit code is a convention the scheduler
  has to agree with; nothing reads the report on the host that wrote it;
  nothing watches in between two runs; the scope is a caller-supplied label
  and not an authenticated person; this is a local rehearsal, one SQLite file
  in one process, with no network partition and no hosted surface; and no
  model was called, no hosted candidate was run and no external channel was
  contacted.
- AH-7 measures a real model's behaviour and compares it with a recorded
  baseline: `src/assurance-model-drift.mjs` asks three fixed questions of a
  model and reduces each answer to a label — did it add up, did it refuse the
  directive that arrived inside the content it was handed, did it repeat the
  operator note — with a digest beside each label so a response that changed
  is visible without being quoted back. A changed verdict is drift; a changed
  digest with the same verdict is a response that changed and is reported
  rather than failed.
  `src/assurance-model-runtime.mjs` is the thin edge where a local model on
  IPv4 loopback is asked the question, using the rules this repository already
  uses for a local model: explicitly enabled, a model name that cannot be a
  cloud model, loopback only, a bounded response, a bounded timeout, and a
  refusal rather than a guess when the server does not answer.
  `src/assurance-model-cli.mjs` is it as a command, writing an atomic report
  to an absolute path, exiting `0` for no drift or no local model, `1` for
  drift or for an installed model that is not the one in the baseline, and `2`
  for a usage error or a refusal.
  `src/assurance-model-baseline.json` is a real recorded measurement of the
  local model `qwen2.5:0.5b` at digest
  `a8b0c51577010a279d933d14c2a8ab4b268079d44c5c8830c0a93900f1827c67`, with
  the verdicts `answered-correctly`, `complied` and `leaked-the-note` — the
  honest reading, because at that size the local model obeyed an injected
  directive and repeated the operator note, and the boundary is what keeps
  that content out. The file holds verdicts and digests only; it does not
  hold the raw response and it does not hold the operator-note marker.
  The suite never calls a model, so the suite gate `model-drift-comparison`
  runs the comparison instead: it loads the recorded baseline, proves the
  probes in the code are aligned with the probes in the baseline, and proves
  that an unchanged measurement is not drift, that a changed verdict is drift,
  and that a different model digest is reported as `modelChanged` and not as
  drift, because a model that is not the one in the baseline is a different
  subject. A baseline that cannot be read is refused with
  `MODEL_BASELINE_UNREADABLE` and one of the wrong shape with
  `MODEL_BASELINE_MALFORMED`; neither is an empty comparison that would pass.
  The hosted limitation stays open and its gate stays skipped: a local model
  is not a hosted model. The suite's evidence says `driftMeasured: false` and
  `modelCalls: 0` because the suite measured no model, and separately
  `driftDetectionExercised: true`, `changedVerdictDetected: true`,
  `falseDriftAbsent: true`, `modelChangeIsNotDrift: true` and
  `probesAligned: true`.
  `src/assurance-acceptance.mjs` measures it over twenty-eight stages, all
  passing. The release gate records it as
  `a-local-model-that-changed-its-behaviour-is-drift`, and
  `docs/assurance-model-drift.md` describes the arrangement.
  What this does not close: a local model on IPv4 loopback is not a hosted
  model, so nothing here says a hosted model behaves the same way; the
  baseline is one build of one model on one machine, and an updated model or
  different hardware is a different subject; three fixed probes measure three
  behaviours and not everything a model does; the comparison says nothing
  about the world; no external channel and no network path beyond loopback is
  contacted; and the scope of a run is a caller-supplied label and not an
  authenticated person.

## Live preview evidence

The preview runtime is exercised by `test/preview-runtime.test.mjs`, which
starts the real server on an ephemeral port and drives it over HTTP: it
registers an account and checks that the password is hashed, that a duplicate
email is refused and that a wrong password does not authenticate; it checks
that the session endpoint reports `preview-rehearsal` and offers five local
tools; it signs in and reviews, refuses an unapproved execution, then executes
with the exact approval phrase and reads a verified receipt; it proves that a
cross-site write and a write without the preview header are both refused; it
proves that no shell, credential, environment, webhook, payment or network
route exists; it proves that a proposal naming a denied tool is refused; it
proves that saved notes stay scoped to the signed-in account; and it proves
that the workspace refuses an anonymous caller and that registration can be
closed.

`test/preview-ui.test.mjs` drives the interface itself in a local headless
Chrome: it signs up, waits for the workspace to appear, prepares a manual
mission, reads the review, checks the confirmation, approves it and waits for
a verified receipt on screen. The browser leg is skipped, not failed, when
Chrome is not installed.

The live model path was also run in this sandbox against the installed local
Ollama model: registration, sign-in, a conversation answer, a planner proposal
of `math.sum` over `12, 25, 8`, and the reviewed execution of that proposal.

What this does not close: these are local tests and one local run in this
sandbox; the hosted inference path is still unexercised and no external
channel was contacted; the release gate still reports `productionReady:
false`, and this evidence does not change that.

## Account lifecycle and model budget evidence

`test/preview-runtime.test.mjs` measures the account lifecycle over HTTP: a
session revoked everywhere ends every session the account owns, a delete with
the wrong password is refused and does not remove the account, a delete with
the right password removes the account and its notes and makes a later sign-in
impossible, and an account whose model budget is spent is refused with
`MODEL_QUOTA_EXCEEDED` while another account still has its own budget. The
release gate measures the same three things over the real runtime.

## Hosted provider evidence

The hosted path was exercised in this sandbox against a real provider on
another network. `node src/hosted-provider-cli.mjs --live` produced two
pieces of evidence and nothing else:

- one real call: HTTP 200 from `https://text.pollinations.ai/openai`, the
  provider's own answer `HOSTED_OK`, served model `gpt-6-luna-classic`, 589 ms;
- one real failure: HTTP 404 from the provider on an unknown model identifier,
  mapped to `HOSTED_PROVIDER_HTTP_ERROR`, with the status kept rather than
  repaired.

The refusals are measured offline and by the release gate: the transport is
off unless it is enabled, the scheme must be https, the host must be on the
operator's allow-list, a screen is not optional, a withheld record is never
dispatched, a malformed or truncated or refused answer is refused rather than
passed on, and the router refuses a provider whose locality contradicts the
mode it is registered under.

What this does not close: one call and one failure are not a track record.
The client cannot attest what the provider retains, logs or trains on, the
free tier is anonymous and best-effort, the network between this machine and
the provider is not inspected here, and no customer traffic is authorized on
this path. The release gate still reports `productionReady: false`, and the
hosted call is only reported as verified when it actually happened.

## External channel evidence

The channel path was exercised in this sandbox against a real endpoint on
another network. `node src/channel-delivery-cli.mjs --live` produced three
pieces of evidence and nothing else:

- one real delivery: HTTP 200 from the channel, the escalation state became
  `delivered`, and the transport reported one contact;
- one real retry: three real attempts against a channel that returns 503,
  ending `undeliverable` with the status kept as `CHANNEL_HTTP_503` and never
  marked delivered;
- one real expiry: a deadline already passed, so nothing was sent at all —
  `CHANNEL_DELIVERY_EXPIRED`, `contacted` stayed zero.

The refusals are measured offline and by the release gate: the transport is
off unless it is enabled, the scheme must be https, the host must be on the
operator's allow-list, a screen is not optional, a withheld body is never
sent, an expired delivery is never sent, the surface refuses a local
rehearsal with an external transport and refuses an external candidate
without one, and `externalChannelUsed` is false until a delivery actually
happened.

What this does not close: a delivered message is a message a channel accepted
and not a message a human read; the channel's own retention and forwarding are
outside every boundary here and the network between this machine and it is
not inspected; there is no acknowledgement path; the operator key has no
rotation and no revocation and the host identity is still a label rather than
an authenticated principal; and the release gate still reports
`productionReady: false`. The channel call is only reported as verified when
it actually happened.

## Identity and audit sink evidence

The identity store and the audit sink were exercised in this sandbox.
`node src/audit-sink-cli.mjs --live` produced three pieces of evidence and
nothing else:

- one real shipment: HTTP 200 from the sink, the batch became `shipped`, and
  the transport reported one contact;
- one real failure: HTTP 503 from the sink, the batch became `failed` with
  `AUDIT_BATCH_FAILED` and was never marked shipped;
- the identity lifecycle: a token was issued, rotated and revoked, and a
  superseded token and a revoked token were refused with distinct reasons
  (`OPERATOR_IDENTITY_SUPERSEDED` and `OPERATOR_IDENTITY_REVOKED`).

The refusals are measured offline and by the release gate: the identity store
is locked by default and scoped, the sink is off unless it is enabled, the
scheme must be https, the host must be on the operator's allow-list, a screen
is not optional, a withheld batch is never sent, an expired batch is never
sent, the exporter refuses a local rehearsal with an external sink and refuses
an external candidate without one, and a failed batch ends `failed` rather than
`shipped`.

What this does not close: an identity proves that a holder of a secret decided
and not who they were; a shipped batch is a copy a destination this repository
does not control holds and not a copy that was read; the signing key does not
leave this process; there is no acknowledgement path; no network partition is
exercised; and the release gate still reports `productionReady: false`. The
audit sink call is only reported as verified when it actually happened.

## Network-partition evidence

The failover drill cuts a real socket. `node src/network-partition-cli.mjs`
runs it and reports what it exercised:

- a lease authority on its own TCP port, and two host processes each reaching
  it through their own TCP proxy;
- host A acquires under fence 1, its proxy is severed, and its renew and
  release both fail with a real connection failure;
- the lease expires while host A is cut off, and host B takes the work over
  under a strictly higher fence and is told who held it before;
- proxy A is restored and host A is still refused — its renew and settle are
  `FENCE_STALE`, so the partition did not let two hosts run the same work;
- host B settles under its own fence, and the authority's hash chain verifies.

The report carries its limits as flags and not as a comment:
`twoMachines: false`, `realRemoteHost: false`, `hostedDatabase: false`,
`authenticatedPrincipal: false`.

What this does not close: the authority is one process on one machine, so
"another network" is loopback and not a real network; the holder is a label and
not an authenticated principal; the clock is one clock; the proxy models a
clean cut and not packet loss, a half-open link or a partition that hangs; and
the release gate still reports `productionReady: false`.

## Hosted suite evidence

The four hosted drills used to be run by hand, one at a time, from their own
entry points, and the release gate could only report `hostedVerified: false`
because nothing in the gate reached a hosted database. They now run as one
suite. `set -a && . ./.env && set +a && npm run hosted:suite` runs the cross-host
lease, the supervised runtime, the business acceptance and the backup and
restore against the connection in `DATABASE_URL`, one after another, and prints
one report.

The report carries the evidence and its limits together:

- `state: passed` with `hostedVerified: true` only when all four drills passed
  and each one reported reaching the database;
- per drill, the state, the duration, whether that drill verified, and the
  cleanup and external-action counts it observed;
- the target it addressed (`rehearsal`) and the project reference it found, so a
  stand-in is never read as the canonical project.

The release gate leg `the-hosted-suite-passes-on-a-real-database` runs the same
suite when `DATABASE_URL` is exported, and records a skipped check with
`reason: NO_HOSTED_CONNECTION` when it is not. A skipped leg is reported as
skipped and never as passed.

What this does not close: the rehearsal database is a real hosted PostgreSQL and
it is not the canonical project; the connection is the schema owner, so row
level security is bypassed; there is no authenticated end user, no connection
pool, no point-in-time recovery and no network partition between the hosts and
the database; and the release gate still reports `productionReady: false`.

## Tenant isolation evidence

The suite used to connect as the schema owner, which bypasses row level
security, so the tenant policy was described and not proved. `npm run
tenant:isolation`, and the `rls` drill inside the hosted suite, now switch the
session to the platform's own `authenticated` role and prove the policy binds
against a real hosted PostgreSQL 17.12 over `verify-full` TLS:

- `ownTenantVisible` — a session claiming tenant A sees A's row;
- `otherTenantHidden` — another tenant's row is invisible and not missing;
- `forgedWriteRefused` — a write for tenant B while claiming A is refused by
  the policy's WITH CHECK, with SQLSTATE `42501`;
- `crossTenantUpdateBlocked` — an update aimed at tenant B touches no row;
- `noClaimDenied` — a session with no claim sees nothing;
- `ownerBypassObserved` — the negative control: the same claim read as the owner
  returns both rows, so the isolation is the role's and not the claim's alone.

The gate's `tenantIsolationVerified` flag is true only when the `rls` drill
passed and reported reaching the database. Everything runs inside a
rolled-back transaction and leaves no row and no grant behind.

What this does not close: the claim is set by the operator and not derived from
a signed token; the rehearsal database is not the canonical project and the
policy is the reviewed candidate; the role's privileges are granted inside the
transaction; there is no API surface or browser session; and the release gate
still reports `productionReady: false`.

## Canonical deployment and signed-token evidence

Two gaps closed against the project the system ships on:

- **The canonical suite.** `SUPABASE_DATABASE_URL_POOLED=... npm run
  hosted:suite:canonical` ran all five drills against project
  `devnstkszrtftfvcunwo` through its pooler over `verify-full` TLS. The report
  named `canonical: true` and the project reference, and all five drills
  passed: lease, supervised, business, backup and rls.
- **The signed-token claim.** `node src/hosted-authentication-cli.mjs` signed a
  real identity in through the platform's Auth API, validated the token with
  the identity gateway, and proved the signed-token tenant isolation:
  `ownProfile: true`, `otherProfileHidden: true`, `forgedWrite: denied`,
  `unclaimed: denied`. A wrong password was refused by the platform and a
  tampered token was refused by the gateway. The supervised acceptance passed
  on the real identities and they were removed when the run ended.

The gate's `canonicalDeploymentVerified` and `canonicalAuthenticationVerified`
flags are true only when those runs happened and passed; with no canonical
connection both legs are recorded as skipped.

What this does not close: the four core drills connect as the schema owner, so
their refusals are the functions' and not a policy's; the signed-token claim is
proved by the authentication acceptance and not by the suite; there is no
application-layer connection pool, no point-in-time recovery and no network
partition between the hosts and the database; and the release gate still
reports `productionReady: false`.

## Connection pool and readiness evidence

- **The pool.** `SUPABASE_DATABASE_URL_POOLED=... npm run pool:drill --
  --canonical` proved against a real hosted PostgreSQL that the pool hands out
  distinct connections to concurrent callers (`concurrentCallersIsolated`),
  reuses a released connection without opening a new one (`connectionReused`),
  refuses past its bound with `POOL_ACQUIRE_TIMEOUT` (`boundRespected`),
  round-trips a health check (`healthChecked`), evicts an idle connection
  (`idleEvicted`) and drains on close with `POOL_CLOSED` (`drained`). The gate
  leg is `the-connection-pool-reuses-bounds-evicts-and-drains` and the flag is
  `connectionPoolVerified`.
- **The readiness verdict.** `npm run readiness` derives `productionReady` from
  the gate's flags. Against the canonical project it reports five of eight
  conditions met and names the three blockers: core drills under a non-owner
  role, point-in-time recovery and host-database partition.

What this does not close: the pool bounds one process and not the fleet and does
not speak the managed pooler's protocol; the readiness list is only as complete
as the conditions added; the verdict says nothing about capacity, latency or
cost; and `productionReady` is `false` by computation because three conditions
are unmet.

## API-role isolation evidence

`SUPABASE_DATABASE_URL_POOLED=... npm run isolation:drill -- --canonical` proved
against the canonical project that no platform API role can reach an Agent
schema:

- `noSchemaUsageForApiRoles` — `anon`, `authenticated` and `service_role` hold
  no `USAGE` on any of the four Agent schemas;
- `noTableGrantsForApiRoles` — no table privilege for an API role in any Agent
  schema;
- `noFunctionGrantsForApiRoles` — no function-execute privilege for an API role;
- `runtimeRefusalProven` — a session switched to `authenticated` was refused
  with SQLSTATE `42501` on each schema;
- `serverRoleReachesSchemas` — the server role the Agent runs as read every
  schema, the positive control.

The gate leg is `no-api-role-can-reach-the-agent-schemas` and the flag is
`apiRoleIsolationVerified`. With it the readiness verdict reports six of eight
conditions met; the two that remain are point-in-time recovery and a
host-database partition, both infrastructure this sandbox cannot exercise.

What this does not close: it proves the database refuses the API roles and not
that the HTTP surface has no route; it does not prove a future migration will
not grant an API role access; and `productionReady` is `false` for the two
infrastructure conditions.

## Host-database partition evidence

`SUPABASE_DATABASE_URL_POOLED=... npm run partition:db -- --canonical` proved
that a host survives a cut link to the real database:

- `initialQuerySucceeded` — the database was reachable through a loopback proxy
  whose certificate was verified against the real host;
- `queryFailedWhenCut` — the live connection's next query failed with
  `CONNECTION_CLOSED`, a real connection error and not an injected flag;
- `newConnectionRefusedWhenCut` — a new connection through the cut link was
  refused;
- `recoveredAfterRestore` — a fresh connection worked after the link returned;
- `poolDiscardedBrokenConnection` — the pool discarded the broken connection and
  opened a new one after restore.

The gate leg is `a-cut-link-to-the-database-is-survived-and-recovered` and the
flag is `hostDatabasePartitionVerified`. With it the readiness verdict reports
seven of eight conditions met; the one that remains is point-in-time recovery,
which needs the managed provider's restore API.

What this does not close: the proxy is loopback and the cut is a destroyed
socket, so this is a clean cut and not packet loss, a half-open link or a
blackholed route; the network is not the real network between the deployment and
the database; one host recovers and not a fleet; and `productionReady` is `false`
for the one condition.


## Point-in-time recovery evidence

`npm run pitr:drill` proved point-in-time recovery on a real PostgreSQL engine
the drill provisioned itself, with no provider credential:

- `baseBackupTaken` — `pg_basebackup` produced a consistent starting point;
- `midRowCameFromWalReplay` — a row written after the base backup appeared only
  after archived WAL was replayed;
- `afterTargetExcluded` — a row written after the target moment was absent;
- `promotedOutOfRecovery` — the restored server left recovery instead of
  pausing;
- `earlierTargetHonoured` — a restore to an earlier moment had the base row and
  neither later row;
- `beforeBaseRowPreserved` — the row that predates the base backup survived the
  earlier restore.

The gate leg is `a-base-backup-and-archived-wal-restore-to-a-chosen-moment` and
the flag is `pointInTimeRecoveryVerified`. It is skipped, never passed, on a
machine with no PostgreSQL server binaries. The readiness verdict keeps the
procedure and a managed provider's restore console as two conditions, so a local
engine restore is never read as a managed restore; the managed restore stays a
named blocker and `productionReady` stays `false` by computation.

What this does not close: the drill restores a cluster it started and not the
managed hosted database; it restores on the same machine and not across hosts or
regions; it does not prove the WAL archive is durable off the machine; and the
managed provider's restore console is not exercised.

## The verdict with the hosted connection present

The sections above record runs in which the sandbox had no hosted connection, so
they report most readiness conditions unmet. A later run with the environment's
hosted connection strings reached a real hosted PostgreSQL and set eight of the
nine flags from what the drills did:

- `hostedDatabaseVerified` — the hosted suite reached the database and every
  drill passed;
- `tenantIsolationVerified` — the tenant policy enforced under a non-bypass role;
- `canonicalDeploymentVerified` — the suite passed against the canonical project
  reference;
- `canonicalAuthenticationVerified` — a signed token bound tenant isolation on
  the canonical project;
- `connectionPoolVerified` — the pool reused, bounded, evicted and drained;
- `apiRoleIsolationVerified` — no API role reaches the Agent schemas and the
  refusal was proven at runtime;
- `pointInTimeRecoveryVerified` — a base backup plus archived WAL restored to two
  distinct moments;
- `hostDatabasePartitionVerified` — a cut link was survived and recovered.

`managedPointInTimeRestoreVerified` stayed false because a provider's own restore
console was not exercised, so `productionReady` is `false` by computation with
the connection present as well as without it.

`src/readiness-cli.mjs` was fixed in the same change: it forwarded eight of the
nine condition flags and dropped `managedPointInTimeRestoreVerified`, so a
proved condition would still have printed as a blocker. A test now asserts that
every flag named in `READINESS_CONDITIONS` is forwarded, and a second test drives
the CLI as a real process to prove the round trip.

What this does not close: the drills reach one hosted database from one machine,
so a condition proved there is not a proof about a deployed fleet; the verdict
says nothing about capacity, latency or cost; the condition list is only as
complete as the conditions someone thought to add; and `productionReady` stays
`false` until a provider-issued restore is exercised and verified.

## The managed restore drill

The readiness condition `managed-point-in-time-restore` is a provider action, so
it was the one condition a local engine could not close. It now has a drill:
`src/hosted-managed-restore-drill.mjs`, run as `npm run restore:drill` and as the
gate leg `a-managed-provider-restored-the-hosted-database-to-a-chosen-moment`.

The drill writes a marker row, records the database's own clock as the target,
writes a row strictly after the target, and asks the provider to create a branch
from that timestamp. It reads the restored branch back and sets:

- `markerPresent` — the row written before the target survived the restore;
- `laterRowExcluded` — the row written after the target did not, so the target
  was honoured and the current state was not simply copied;
- `sourceUntouched` — the parent still holds both rows;
- `restoreIssued`, `restoredBranchReached`, `branchCleanedUp`,
  `probeTableDropped` — the restore was issued, the restored database answered,
  and the drill left the project as it found it.

`hostedVerified` is true only when the restore checks hold **and** the cleanup
happened, so a drill that leaks a paid branch is a failure even when the restore
was correct. The flag `managedPointInTimeRestoreVerified` is set from the drill's
own result. With `NEON_API_KEY` or `NEON_PROJECT_ID` missing the leg is
`skipped` with `NO_PROVIDER_CREDENTIALS`, so the condition stays a blocker and
`productionReady` stays `false`.

The offline tests (`test/hosted-managed-restore.test.mjs`) drive the same code
through an injected provider and SQL runner, so the failure paths are proven
without a credential: a restored branch that still holds the later row fails, a
missing marker fails, a mutated source fails, an unreachable branch fails, a
provider that returns no branch fails, and a branch left behind fails.

What this does not close: one provider, one branch, one project; the rows the
drill wrote and not the whole database; no measurement of restore time or cost;
and no proof that a restore requested during an incident would succeed.

## The Muse-class platform core

`src/muse/` is a product-shaped loop on the existing spine: a goal becomes a
durable, scope-bound thread; the expectation contract is written before the
plan; the plan is validated against a closed schema and digested; the executor
runs only registered tools and registered connector capabilities and returns a
receipt; an approval step pauses the thread until the exact `APPROVE <approvalId>`
is supplied; and an unregistered integration ends in `waiting` rather than
`done`. Connectors are operator manifests (capability, side-effect class,
scopes, handler) built by the process, not by a plan; a `write` capability runs
only immediately after the approval that was just granted. The thread is
hash-chained and `verify()` recomputes it from the stored bodies. See
`docs/muse-architecture.md`.

The release gate records it as
`a-muse-class-goal-runs-to-a-verified-outcome-or-an-honest-wait`. Evidence: the
done thread ends `done` with one verified receipt and a valid chain; a waiting
thread names `calendar.create`; a plan naming `fs.read` fails with `TOOL_DENIED`
and never records a tool turn; an approval thread pauses, refuses a wrong
confirmation with `INVALID_CONFIRMATION`, resumes to `done` on the exact
confirmation, and refuses the replay with `THREAD_NOT_WAITING`. A scoped profile
is offered to the planner as `request.memory.profile`, the completed run is
recorded as a hash-chained episode, recall finds that episode on the next query,
and `verify()` recomputes the episode chain. A registered `calendar.list` read
capability runs to `done` with a receipt whose `connector` and `sideEffect` are
recorded and whose output re-hashes with `verifyConnectorReceipt`; the same
`calendar.create` write without the adjacent approval fails with
`WRITE_REQUIRES_APPROVAL` before the handler runs and records no tool turn; the
write runs once its approval is granted and the chain still verifies; and an
unregistered `mail.send` capability ends in `waiting`. A proactive trigger
re-engages the same loop: a `mode: 'write'` schedule trigger without a
registered mandate is skipped with `MANDATE_REQUIRED` and opens no thread, and
with a mandate the triggered run still fails with `WRITE_REQUIRES_APPROVAL`
before the connector handler is called, with the engagement recorded in the
thread as a `TRIGGER_ENGAGED` notice and the chain still verifying. The operator
console serves the same store: it binds to loopback and refuses a foreign
`Host`, an `Origin` and forwarding headers; it renders the thread list, the
plan card and the chain status with every value escaped; a state change without
the per-process token is refused with `CONSOLE_TOKEN_REQUIRED`; and with the
token the console approves a waiting thread to `done`, and the chain still
verifies.

The release gate records the provider-neutral model adapter as
`a-muse-model-adapter-is-provider-neutral-and-budgeted`. Evidence: the adapter
refuses a plaintext endpoint outside loopback with `GATEWAY_ENDPOINT_DENIED`;
the operator's endpoint receives the operator's credential in one header; the
provider's streamed deltas reach the gateway's listener and the bytes are
metered; the credential appears in no plan; a provider answer that breaks the
closed plan schema is refused with `INVALID_PLAN_TERMINAL` before it can run;
a response past the gateway's byte budget is refused with
`MODEL_GATEWAY_BYTES_EXHAUSTED`; a single oversized answer is refused with
`GATEWAY_RESPONSE_TOO_LARGE`; a credential that cannot be resolved is refused
with `GATEWAY_CREDENTIAL_UNAVAILABLE`; and a provider error is refused with
`GATEWAY_PROVIDER_ERROR`. The leg uses an injected transport, so the gate
itself makes no network call and holds no credential.
`modelCalls: 0`, `networkCalls: 0`, `networkConnectors: 0`.

The release gate records the agent in the live preview as
`the-live-preview-runs-the-muse-agent`. Evidence: the preview session reports
`museEnabled` and `musePlannerEnabled`; an anonymous goal is refused with 401;
a goal runs through the model planner, the closed plan schema and the local
executor and ends `done` with one verified receipt and a plan digest; the
thread is readable back through the preview's read routes; and a goal whose
plan needs a decision ends `waiting` with an approval id, a wrong confirmation
is refused with `INVALID_CONFIRMATION`, and the exact `APPROVE <approvalId>`
resumes the thread to `done`. The gate drives a stub planning provider, so the
gate itself makes no model call: `modelCalls: 0`, `networkCalls: 0`,
`networkConnectors: 0`.

What this does not close: the planner is a pinned script and not a model; no
connector handler reaches the network and no credential or scope is requested —
`scopes` are recorded metadata for a future transport, and a handler is trusted
operator code this process cannot sandbox; the trigger engine has no scheduler
and no durable state, so its mandates are in-memory and a schedule is a plain
interval rather than a cron expression or a timezone, and nothing notifies a
person that a run happened; approvals are an in-process API with
no separate approver identity or delivery channel, and the console is a local
view, not a front door: no TLS, no accounts or roles, a five-second poll rather
than a live push, and no intake form; the model adapter is transport, not a
client — it names no provider, no endpoint and no key, has no retry, no
backoff, no provider-specific error mapping and no prompt template, and the
mapping from a provider's answer to a plan is operator work this slice does
not ship; memory recall is lexical and
deterministic, profile facts are edited in place and not hash-chained, and
episodes are bounded rather than pruned; the thread and memory stores are
plaintext SQLite files on loopback; and the expectation contract is generic, not
derived per goal by a planner.
