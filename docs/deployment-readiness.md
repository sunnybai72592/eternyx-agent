# Making ETERNYX production ready

Status: **the plan, and the first three gates closed.** The repository already has
the agent's governance spine, the tool protocol, the memory, the evidence
chain and a release gate that proves them, and
[the production-readiness verdict](production-readiness.md) computes whether the
*hosted database* conditions are met. What it does not have is the
scaffolding of a *deployment*: one durable store behind a real identity
system, a real model provider, secrets and transport a company can stand
behind, and a service that an operator's proxy can put in front of people.

This page names the gaps as gates. A gate is closed when a drill proves it,
not when a document claims it. Each gate says how it is proved, and the last
section says plainly what is still open.

## The gates

| Gate | What it closes | How it is proved | State |
| --- | --- | --- | --- |
| **P1 · The service** | The runtime runs as a service: it binds where it is told, it answers liveness and readiness, it records every request with an id, and it drains on a stop signal. | A live runtime on a real port: `/api/health` and `/api/ready` are answered, the reply carries a request id, and one log line per request names the route, the status and the time. | **closed** |
| **P2 · Identity** | Accounts and sessions are not one hand-rolled row in one local file. Sign-up, sign-in, session lifetime, revocation and password reset are a real identity system on a real database. | A drill that signs up, signs in, restarts the process, signs out everywhere and deletes the account, and shows the session state change is real. | **closed** |
| **P3 · Durable state** | The threads, the memories, the evidence and the ledger live in a hosted database that survives a restart and is shared by more than one host. | A drill that runs the agent, restarts the process, and reads the same thread back from a second host against the same database. | **closed** |
| **P4 · A real model** | Planning and chat run against a chosen provider with a credential the operator holds, not against a laptop's model server. | A drill that plans a goal through the hosted provider and shows the plan was validated by the same closed schema before anything ran. | open |
| **P5 · Secrets and transport** | No credential is in a file, a log or an image; the link to the outside is TLS, and the answer is keyed to a real identity. | A drill that reads the logs and the images and finds no credential, and that refuses a plaintext connection and a foreign `Host`. | open |
| **P6 · Observability** | A failure at three in the morning is a page, not a silence: logs, metrics and traces on the paths that matter, with alerts that fire on the real failure. | A drill that breaks the model provider and the database in turn and shows the alert that fired and the trace that named the cause. | open |
| **P7 · The gate runs the production checks** | The release gate proves the production conditions, not only the rehearsal, and a release cannot be declared on a rehearsal alone. | The gate's own output: each condition is either proved or named as not proved, and the verdict says which. | open |

## P1 · The service, closed

The runtime was a script that listened on a port. It is now a service:

- **`GET /api/health`** — liveness. It says the process is serving, how long
  it has been up, and what it can do: whether the agent's planner is on,
  which stores are open, where chat runs. It names no key, no path, no
  account and no file, and the release gate checks that it does not.
- **`GET /api/ready`** — readiness. It says whether the service can do the
  job it was started for. Without the agent's own thread store it answers
  `503` and names the reason, rather than claiming to be ready.
- **Every request is identified.** Each reply carries `X-Request-Id`, and
  each request is recorded once with its id, method, path, status and
  duration. A report of "it broke at 14:03" can be matched to one request.
  The record carries no body, no account and no key.
- **The operator's entry point is configuration.** `ETERNYX_PREVIEW_HOST`
  says which interface to bind and `ETERNYX_PREVIEW_LOG=0` turns the log
  off. The log is one JSON object per line, so a shipper can read it without
  a parser. No new `package.json` script is added for this gate: the service
  is the same `npm run preview:live` entry point it already was, and the
  probes are routes on that service rather than a separate command.
- **Stopping is a drain.** `SIGINT` and `SIGTERM` close the model routers and
  the runtime's stores before the process leaves.

The proof lives in `test/preview-service.test.mjs` and in the release gate's
`the-live-preview-runs-as-a-service` leg.

## P2 · Identity, closed

The preview's identity was one row in one SQLite file, and its sessions were
keys in a `Map` inside one process. An account that vanished when the file was
deleted and a session that vanished when the process stopped is not an
identity system. It is now one:

- **One interface, two implementations.** `src/hosted-identity-service.mjs`
  keeps accounts, sessions and password resets in a real hosted PostgreSQL;
  `src/local-identity-service.mjs` is the rehearsal store for a sandbox that
  needs a store it can wipe without a network. The runtime asks for an
  identity service and does not know which one it got.
- **A password is never stored, never logged and never compared in the
  clear.** `src/password-hashing.mjs` is the one implementation — a 16-byte
  salt, scrypt (N=16384, r=8, p=1), a 64-byte digest, a constant-time
  comparison — and the local store and the hosted store both use it.
- **A session token is stored as its SHA-256 digest.** A database that leaks
  hands over digests, not live sessions. The row carries an expiry and a
  revocation stamp, and the database compares its own clock.
- **Signing out everywhere is one statement**, so no session of that account
  can be missed by a loop that did not see every row.
- **A password reset is one-use.** The token is stored as its digest, it
  expires, and it is spent by the same statement that reads it. A spent reset
  revokes every session of that account.
- **The schema is private.** `db/identity-candidate.sql` is a first-class
  hosted migration now (`20260106000500_agent_identity.sql`), in a schema no
  API role can reach.
- **The operator's credentials are read from the environment**, and from the
  repository's gitignored `.env` file when they are not already exported. A
  value already in the environment is never overwritten and no value is ever
  printed.

The proof is `src/hosted-identity-drill.mjs`, run against a real managed
PostgreSQL: it registers, refuses a wrong password, opens a session, closes
the connection and opens a new one, and the session is still live — the state
is in the database, not in a process. It spends a reset once and is refused
the second time, sees the old password stop working and the new one work,
sees every session revoked by the reset, signs out everywhere, and deletes
the account with its sessions. The drill leaves the database as it found it.

The release gate's leg is `the-identity-system-runs-on-a-real-database`. With
no hosted connection it is skipped with the reason `NO_HOSTED_CONNECTION` and
never passed. `docs/identity.md` is the full page.

## P3 · Durable state, closed

The gate is **closed**, and the work behind it is seven vertical slices.

**The exit review.** The gate says two things: what it closes — "the threads,
the memories, the evidence and the ledger live in a hosted database that
survives a restart and is shared by more than one host" — and how it is
proved: "a drill that runs the agent, restarts the process, and reads the same
thread back from a second host against the same database". Both are now true
against a real hosted PostgreSQL. The mission drill runs a goal, closes the
connection that ran it and never reopens it, and a **second host** reads the
same mission back — the same thread, the same turns, the same verified hash
chain, the same charges, the same audit entries — and replays the work without
charging or recording it twice. Six further slices took the state further
than the criterion asks: the schemas hardened against the privileges a managed
database hands out by default, the recovery of a mission whose host died, a
person's memory hosted, the money hosted and reconciled, one status for the
mission that every host derives the same way, the supervision that notices a
dead worker and does not do its work twice, and the restore of all six planes
together with the published rollback rehearsed on a schema the drill owns.

So the gate closes. It closes **on its criterion**, and not on a promise: the
evidence is the drills, the release gate's legs, and the numbers recorded in
`docs/personal-intelligence-os-progress.md`.

**What is done.** A mission is now a hosted record. `src/muse/hosted-thread-store.mjs`
keeps the thread, its hash-chained turns, the mission's charges and the
mission's audit entries in a real hosted PostgreSQL, under one mission id
that joins them. The orchestrator awaits its store, so the same agent runs
against the hosted plane and against the local file.

The proof is `src/hosted-mission-drill.mjs`: the agent runs a goal whose plan
pauses for an approval, the approval is granted, the connection that ran the
mission is closed and never reopened, and a **second host** reads the same
mission back — the same thread, the same turns, the same verified hash chain,
the same charges, the same audit entries. The work is then replayed from the
second host: the approval cannot be granted twice, the charge is not charged
twice and the audit entry is not recorded twice. The release gate's leg is
`a-mission-survives-its-host-and-is-read-back-by-a-second-one`, skipped with
the reason `NO_HOSTED_CONNECTION` and never passed when there is no hosted
connection. `docs/mission-plane.md` is the full page.

**What is done, since that slice: the schemas are hardened and proved.** The
Agent's schemas say in their own SQL that no API role may reach them, and a
managed database does not read the SQL: it hands `anon`, `authenticated` and
`service_role` privileges by default, and PostgreSQL grants `EXECUTE` on a new
function to `PUBLIC` by default. A real leak was found and fixed in the
rehearsal database, and the fix exposed a second, quieter one — the identity
and mission candidates revoked the API roles *before* their tables were
created, which is a revoke on nothing, so those schemas were created with the
platform's defaults in place.

`src/hosted-privilege-audit.mjs` now audits the **effective** privileges: for
every relation, every sequence and every routine in every Agent schema it
asks PostgreSQL, through `has_*_privilege`, what each role may really do — so
a privilege that arrives through `PUBLIC` or through another role is counted
rather than hidden. It carries a positive control, so a clean audit of an
empty database is a failure and not a pass.

`db/privilege-hardening-candidate.sql` is the forward fix for a database that
was migrated before the revocations existed: it revokes the schema, every
existing table, sequence, function and procedure, and the default privileges,
from `PUBLIC` and from the API roles. It is generated into
`supabase/migrations/20260106000700_agent_privilege_hardening.sql` with its
manual rollback beside it.

The proof is `src/hosted-privilege-drill.mjs`: it creates the mission and
identity schemas and shows they are clean the moment they are created, grants
a privilege **on purpose** and shows the audit sees it, applies the forward
migration and shows the audit sees it gone, and proves the isolation the
schema claims — one tenant's mission is invisible to another, one account's
mission is invisible to another, and one account's password does not open
another account's session. The release gate's leg is
`the-agent-schemas-are-hardened-and-isolated`, skipped with the reason
`NO_HOSTED_CONNECTION` and never passed when there is no hosted connection.
`docs/privilege-hardening.md` is the full page.

**What is done, since that slice: a mission survives the death of its host.**
The mission plane keeps the thread, the charges and the audit entries. It does
not keep the state the mission is *in*, and the state is exactly what a killed
host leaves behind: is the approval still pending, has the controlled action
already happened, who owns the right to finish the mission.

`src/muse/hosted-execution-store.mjs` is the plane that keeps it. An
*execution* row holds the account, the plan, the hash of that plan and the
state; an *approval* row keeps the claim and the decision apart, because a
worker that claimed an approval and died has decided nothing; a *claim* row
carries a **fence**, so a second worker that finds a live claim is refused and
one that finds a stale claim takes the mission with a higher fence and locks
the old owner out; and an *effect intent* is written before the effect
happens, so a host that dies mid-action leaves a record that says it may have
happened.

The proof is `src/hosted-recovery-drill.mjs`, and it is the only drill here
that kills a **process**. It starts a host as its own operating-system
process, lets it reach a boundary — waiting for an approval, holding a
claimed approval, holding a granted approval, holding a performed action
without its receipt, dying inside a charge, dying inside an audit, holding an
action that cannot be read back — kills it with `SIGKILL`, **confirms the
process is really gone**, and then starts a second, independent process that
finishes the mission from the database alone. Afterwards it counts: one
authorised action, one logical charge, one completion receipt, one completion
audit entry. Two workers racing for the same mission produce one winner and
one refusal; another tenant, another account, a revoked session and a
cancelled mission are all refused; and a database connection that is
terminated underneath a working host leaves a mission the next host can
finish, exactly once. The release gate's leg is
`a-mission-survives-the-death-of-its-host-and-is-finished-by-another`,
skipped with the reason `NO_HOSTED_CONNECTION` and never passed when there is
no hosted connection. `docs/hosted-recovery.md` is the full page.

**What is done, since that slice: a person's memory is a hosted record.** The
local memory was one SQLite file on one machine, so the agent that was meant to
remember a person across sessions had to be the same process that wrote the
memory down.

`src/muse/hosted-memory-store.mjs` is the hosted plane. It keeps the *model*
identical to the local store — the same canonical body, the same hash rule and
the same deterministic lexical recall, shared in `src/muse/memory-chain.mjs`, so
the two memories cannot drift into being two different memories. It keeps a
mutable **profile** (the current facts about a person, bounded at 64) and an
append-only, hash-chained list of **episodes** (what a past run actually did,
bounded at 512). The account is **bound to the store** at creation rather than
passed in with each call, so a memory belongs to a person and not to a tenant:
two accounts in the same tenant do not share a profile. The sequence numbers
are assigned under a transaction and an advisory lock, so two hosts appending
at once cannot claim the same number and a missing episode is a gap in the
chain.

The proof is `src/hosted-memory-drill.mjs`. It starts Host A as its own
operating-system process, and Host B as a **separate, independent** process, and
Host B reads back the memory Host A wrote: the same profile facts with their
sources, the same episodes, a chain that still verifies, and a recall that
ranks the relevant episode first. A third host repeats the recall and gets the
same order and the same scores. The first episode written again is one
duplicate and not two rows. Another tenant sees nothing; another account in the
same tenant sees nothing; a host that names an account it does not hold the
session for is refused with `ACCOUNT_MISMATCH`; a revoked session reads
nothing. The profile ceiling of 64 facts is real and the next fact is refused.
The drill then deletes only its own rows, verifies the counts are zero, and
computes its verdict *after* the cleanup. The release gate's leg is
`the-personal-memory-is-a-hosted-record-that-a-second-process-reads-back`,
skipped with the reason `NO_HOSTED_CONNECTION` and never passed when there is
no hosted connection. `docs/hosted-memory.md` is the full page.

**What is done, since that slice: the money is a hosted record.** The local
ledger (`src/cost-ledger.mjs`) was one SQLite file on one machine. It enforced
the financial limits outside model control — which is the part that matters —
but only that machine could enforce them, while the mission's own charges
lived in a hosted database and the two were reconciled by a comparison rather
than by one table.

`src/muse/hosted-cost-ledger.mjs` keeps the local ledger's rules exactly: the
ceiling is established once and can never be raised, a reservation past it is
refused in the same transaction that would have created it, a settlement above
the reservation is refused, a charge can never exceed what was reserved, and
closing a mission settles the cost and releases the remainder with both
recorded. The account is **bound to the ledger** at creation, so the money
belongs to a person and not to a tenant. The state changes happen under a row
lock inside a transaction, so two hosts reserving against one ceiling cannot
both pass it. `src/muse/hosted-cost-reconciliation.mjs` compares the ledger's
settlement with the mission plane's charges — two records written by different
code — and reports the difference in micro-USD when they do not agree.

The proof is `src/hosted-ledger-drill.mjs`. Host A opens a mission's money,
reserves against it and settles part of it; Host B, a **separate, independent**
process, reads back the same ceiling, the same settlement and the same
two-entry trail. The settlement reconciles against the mission's own charges
with a difference of zero. The ceiling holds and can never be raised, a
settlement above the reservation is refused, and two hosts racing for one
ceiling produce one reservation and one refusal. Another tenant sees nothing,
another account in the same tenant sees nothing, a mismatched account is
refused with `ACCOUNT_MISMATCH` and a revoked session with `ACCESS_REVOKED`.
The drill deletes only its own rows, verifies the counts are zero, and
computes its verdict *after* the cleanup. The release gate's leg is
`the-money-is-a-hosted-record-that-reconciles-with-the-mission`, skipped with
the reason `NO_HOSTED_CONNECTION` and never passed when there is no hosted
connection. `docs/hosted-ledger.md` is the full page.

**What is done, since that slice: a mission has one status that every host
agrees on.** The mission plane kept the thread, the execution plane kept the
state, and the ledger kept the money — three hosted records, three places to
look, and no single answer to "where is this mission?". Two hosts reading at
different moments could answer differently, and a supervisor that believes a
mission is running while another host cancelled it would do work nobody wants
done.

`src/muse/mission-lifecycle.mjs` is the rule: a mission's status is **derived**
from the records and never stored. The precedence is deliberate — a cancelled
mission is cancelled whatever else says; an effect that cannot be read back is
`reconciliation_required`; the thread's own status is the mission's status,
because the orchestrator already sets it to `waiting` when a mission pauses for
a person; and a mission whose work is done is `settled` only once its money has
been settled too. The moves are a **table**, not a sequence: a done mission
cannot become running again, and a cancelled mission cannot be resumed. Each
status has exactly one **owner** — the thread owns `running`, `waiting`, `done`
and `failed`, the ledger owns `settled`, the execution plane owns `cancelled` —
and an advance writes to the owner and to nothing else.

`src/muse/hosted-mission-lifecycle.mjs` holds what the records cannot answer:
a **claim** on the mission with a monotonic **fence**, so a live claim by
another worker is refused, a takeover raises the fence, and a displaced host
that comes back with its old token is locked out rather than merely slow. Every
transition is appended to a history table, after the move, so the history says
what was asked for and the record it points at is the truth. The account
boundary is the ledger's row — the one account-bound record in this plane — so
another account in the same tenant sees neither the mission nor its history.

The proof is `src/hosted-lifecycle-drill.mjs`. Host A opens a mission; Host B,
a **separate, independent** process, reads back the same status from the same
records and the same three sources. The status is derived, not stored: no
record holds a copy of it, and no claim existed before any host claimed. A
second host is refused a live claim, the takeover gets a higher fence, and the
displaced host's stale advance is refused with `LIFECYCLE_FENCE_LOST`. The
allowed moves are the ones the table allows and each writes the record that
owns the status — `done` moves the thread, `settled` moves the ledger,
`cancelled` moves the execution — while a settled mission cannot be running
again (`LIFECYCLE_TRANSITION_REFUSED`). Another tenant sees nothing, another
account in the same tenant sees nothing, a mismatched account is refused with
`ACCOUNT_MISMATCH` and a revoked session with `ACCESS_REVOKED`. The drill
deletes only its own rows, verifies the counts are zero, and computes its
verdict *after* the cleanup. The release gate's leg is
`the-mission-has-one-status-that-every-host-agrees-on`, skipped with the
reason `NO_HOSTED_CONNECTION` and never passed when there is no hosted
connection. `docs/hosted-lifecycle.md` is the full page.

**What is done, since that slice: a dead worker is noticed, and the work is
not done twice.** The recovery drill proved a mission could be *finished* by
another process. It did not start that process, notice that one died, or
decide whether the dead work may be attempted again — and that decision is
the whole problem. "It crashed" and "it crashed *after* it did the thing"
lead to opposite answers, and guessing is how one piece of work happens
twice.

`src/muse/hosted-supervisor.mjs` is the supervision plane. A **work item**
carries the state, the attempt count and the **fence** of the attempt that
owns it; an **attempt** carries the phase it reached (`claimed`,
`effect_started`, `effect_done`) and how it ended; a **supervisor event** is
the append-only history of what the supervisor was asked to do. The phase is
what makes a crash decidable: the host writes `effect_started` *before* the
effect happens, so an attempt that died at `claimed` certainly did not
perform it, and an attempt that died later *may* have.

`src/muse/supervision-runner.mjs` is the supervisor's loop: it starts an
attempt, watches it, and when the attempt dies it takes the item over — which
raises the fence and locks the dead worker out — and then **reads the effect
back**. A keyed effect that is there means the work is done and is never
attempted again; a keyed effect that is not there means the work may be
attempted again after a backoff; an effect that cannot be read back leaves
the outcome unknown, and the item goes to `reconciliation` and waits. **An
interruption whose outcome is unknown is never retried.** Whether a failure
is retryable at all is the shared retry policy's answer
(`src/retry-policy.mjs`), so a supervision retry and a scheduler retry cannot
disagree about the same code.

The proof is `src/hosted-supervision-drill.mjs`. It **kills** real processes
with `SIGKILL` — the kernel takes them, with no handler and no flush — and
checks four things. A worker that performed its effect and was then killed is
noticed; the effect is read back and found; the work settles and is **never
attempted again** — one attempt, one effect. A worker killed *before* its
effect is rescheduled after a real backoff — a claim before the backoff
expires is refused with `WORK_ITEM_NOT_DUE` — and the second attempt does the
work: two attempts, still **one effect**. A worker that is **displaced** while
it is still running keeps its live lease (`WORK_ITEM_HELD`), the lease
expires, the second host takes the item with a higher fence, and the displaced
host cannot come back (`SUPERVISION_FENCE_LOST`) — and the effect still
happened once. A failure the shared policy calls **terminal** ends the item
at `failed`, is not retried, and cannot be run again
(`WORK_ITEM_NOT_RUNNABLE`). Another tenant sees nothing, another account in
the same tenant sees nothing, a mismatched account is refused with
`ACCOUNT_MISMATCH` and a revoked session with `ACCESS_REVOKED`. The drill
deletes only its own rows, verifies the counts are zero, and computes its
verdict *after* the cleanup. The release gate's leg is
`a-dead-worker-is-noticed-and-the-work-is-not-done-twice`, skipped with the
reason `NO_HOSTED_CONNECTION` and never passed when there is no hosted
connection. `docs/hosted-supervision.md` is the full page.

**What is done, since that slice: the whole mission can be put back.** Six
planes hold the state of a mission — the thread, the execution, the memory,
the money, the lifecycle and the supervision of the work — and a backup of
one of them is a backup of a part of the Agent. Nothing until now proved that
the six together could be restored, and nothing proved that the *published*
rollback actually removes a plane.

`src/muse/hosted-plane-recovery.mjs` states the two rules as pure functions.
A **restore** is proved by parity: every table of the source plane must be
present in the restored plane with the same number of rows and the same
digest over the rows themselves, and the references between the tables must be
there too — a copy of the rows without the references is a set of loose
values. A **rollback** is proved by the published files themselves: the
published migration must create the plane, the published rollback must remove
it with its rows, and the published migration applied again must bring the
plane back empty.

The proof is `src/hosted-plane-recovery-drill.mjs`. It puts **one mission**
into all six planes of the rehearsal database — seventeen rows across the
thread, the charges, the audit trail, the execution, the approvals, the
claims, the receipts, the profile, the episode, the money, the lifecycle
claims and transitions, the work item, the attempt and the supervisor's
history — and then restores every plane into a second schema and compares the
two sides table by table: **17 of 17 tables identical**, row for row and byte
for byte, with the three foreign keys of the mission plane, the three of the
execution plane and every other reference restored with them. Then the
**published** rollback is rehearsed on a probe schema the drill owns: the
published migration creates it, the published rollback removes it together
with its row, and the published migration applied again brings it back
**empty**. The migration rehearsal now also asserts that **every** Agent
schema is gone after the rollbacks, not only the first four. The drill deletes
only its own rows, drops only its own schemas, verifies the counts are zero,
and computes its verdict *after* the cleanup. The release gate's leg is
`a-whole-mission-can-be-restored-and-the-rollback-is-rehearsed`, skipped with
the reason `NO_HOSTED_CONNECTION` and never passed when there is no hosted
connection. `docs/hosted-plane-recovery.md` is the full page.

**What is not done, and is carried forward rather than closed with the gate.**
These are real gaps and they are not closed by this gate closing. They are the
reason the *product* is not ready — they belong to the gates that come after
P3 and to the production conditions, and none of them is hidden by the gate
closing.

- The ledger records what the agent *claimed* it spent. Nothing compares it
  with a provider's bill, so a drift between the claim and an invoice is
  outside the ledger, and a reconciliation is a comparison rather than a
  repair.
- The hosted memory is a place to keep the memory, not the thing that
  remembers: nothing yet decides what is worth remembering, and the memory
  rows are not encrypted at rest and have no retention or purge policy.
- The unified lifecycle gives a mission one status, but the records behind it
  still do not move **together**: an advance touches the record that owns the
  status and the others are read, so a mission can be read in the middle of a
  move.
- The **agent's own deployment** — a scheduler, a supervisor, a rollout — is
  still a preview started by hand. The supervision plane notices that a
  worker died and decides what may happen next, but nothing here *runs* the
  fleet: the drill starts the next attempt, there is no heartbeat daemon, and
  a worker that is slow rather than dead keeps its item until its lease runs
  out.
- **A restore is not yet a runtime that can be pointed at the restored copy.**
  The stores name their own schema in their own code, so a restored plane
  under another name cannot be operated on by that same code until the runtime
  is told where to look. The parity proof says the bytes are the bytes; it
  does not say the agent can be run against them. And no backup is scheduled
  and no backup is kept: the drill captures one and throws it away, so there
  is still no retention policy and no second copy held elsewhere.

## P4 · A real model, open

The gate is **open**, and the work done so far is one slice that moves it
without closing it.

> **Milestone: P4 BLOCKED — no eligible fresh inference route.** The
> freshness safeguards are implemented and tested; no fresh hosted generation
> has been obtained, and no production-readiness claim is permitted. The
> blocker summary, the classified verification snapshot and the reopening
> criteria are recorded in `docs/hosted-model-provider.md` under *P4 blocked
> milestone record*; the compatibility evidence behind them is in the same
> page.

The criterion says two things: what it closes — "planning and chat run
against a chosen provider with a credential the operator holds, not against a
laptop's model server" — and how it is proved: "a drill that plans a goal
through the hosted provider and shows the plan was validated by the same
closed schema before anything ran". The second half is now proved. The first
half is not, and the difference is a credential.

**What is done: the agent's plan can be authored by a hosted model.** A plan
is the only artifact a model may author, so the model that authors it does not
change what a plan is. `src/muse/hosted-model-planner.mjs` points the *same*
planner at a provider on another network and keeps every rule that already
applied: the answer is normalised by the same planner, so a step that names a
tool this agent does not have is dropped rather than granted; the plan is
validated by the same closed schema; and the plan that is recorded is the
plan that was validated, with its digest. What is added is provenance: the
provider, the model it claims to be, and `locality: 'remote'`. The planner
**refuses an adapter that is not remote**, so a loopback model can never put
`remote` into the record an operator later reads.

The proof is `src/hosted-model-drill.mjs`, and it has two halves. The
**offline controls** always run, because they are about the seam and not
about any provider's behaviour: an answer the schema rejects never becomes a
plan, an answer naming a tool this agent does not have loses that step, and
an answer the schema accepts arrives with the digest of the plan that was
validated. The **live call** happens only when an operator asks for it
(`--live`, or `ETERNYX_HOSTED_LIVE=1`), and then it is recorded as having
happened: one request, one plan, one digest. The release gate's leg is
`a-goal-is-planned-by-a-hosted-model-and-the-plan-is-validated`, skipped with
the reason `No operator asked for a live hosted model call` and never passed
when nobody did. `docs/hosted-model-provider.md` is the full page.

The preview runtime can plan on the hosted provider too
(`ETERNYX_PREVIEW_HOSTED_PLANNING=1`), and the session then reports
`planningLocality: 'remote'` and the model it is planning on, so the operator
and the person at the keyboard both know that a goal left the machine. The
switch is off by default.

**What is not done, and keeps the gate open.** The criterion asks for a
provider **with a credential the operator holds**. The live call in this
environment runs on the provider's anonymous free tier, whose quota,
identity and terms are the provider's and are not verified here. A credential
cannot be written into the repository, so this boundary is an operator's to
close, not this code's. The drill names which credential it used —
`operator-held-key` or `provider-anonymous-tier` — so the two are never
rounded up into the same claim. Beyond the credential:

- **A plan that passed the closed schema is a shape, not a correctness
  proof.** It says the model proposed steps this agent can express. It does
  not say the steps are the ones a person wanted, and the digest proves which
  plan was authorised, not that it was a good plan.
- **Nothing here is proved about the provider.** The client cannot attest
  what the provider retains, logs or trains on, nor its uptime, terms or data
  handling.
- **Only the agent's planner was pointed at the hosted provider.** The
  separate mission planner (`src/planner.mjs`) still runs on the local model,
  and the chat route was already hosted-capable before this slice.
- **The local path is unchanged.** Nothing here replaces the offline model; a
  deployment that must not send a goal off the machine keeps
  `planningLocality: 'local'`.

**The live call currently fails, and the failure is not ours.** The fresh
hosted request returns `HTTP 400` with the provider's own message, *"Invalid
model or alias: \"openai/gpt-6-luna:classic\". Must be a valid model name or
alias."* The diagnosis, from live probes against the provider's own catalogue
and documentation:

- the provider's Classic API publishes exactly one model, `openai-fast`, with
  the aliases `openai`, `gpt-oss`, `gpt-oss-20b` and `ovh-reasoning`;
- every one of those names is resolved by the provider to the internal id
  `openai/gpt-6-luna:classic`, which the provider then rejects — so the
  refusal is identical for the model and for all of its aliases, and it is
  raised even when no model is named at all;
- every other model id the provider lists answers `404` "isn't on the Classic
  API";
- the request shape is provably correct: the identical body the provider had
  cached is answered with a valid OpenAI-shaped `chat.completion`.

**One real defect was on our side, and it is fixed.** The one answer the
provider *did* serve came from its shared cache, dated a week before the call
(`x-cache: HIT`, `x-cache-date: 2026-12-13`). Nothing in the transport could
tell a cached answer from a fresh generation, so a stale reply could have been
recorded as a hosted call that had just happened. The transport now reads the
cache evidence from the response headers, refuses a hit with
`HOSTED_PROVIDER_CACHED_RESPONSE`, and the drill and the release gate record
`cached` and leave `hostedCallVerified` / `hostedModelCallVerified` unset for
anything a cache answered. The provider's own refusal is now kept as a short
sanitised label rather than disappearing into a status code. Regression tests
cover the cached answer, the provider error, the timeout and the missing
credential.

**The provider's own model table was read, and it contradicts itself.** The
provider supports model discovery, and both of its catalogue endpoints were
used rather than guessed:

- `GET https://text.pollinations.ai/models` → one model, `openai-fast`,
  `tier: "anonymous"`, aliases `openai`, `gpt-oss`, `gpt-oss-20b`,
  `ovh-reasoning`;
- `GET https://text.pollinations.ai/openai/models` → the OpenAI-shaped list
  with that same single id.

Every identifier the provider itself names was then tried against the Classic
API, one request per 45 seconds so the anonymous rate limit never masked a
result: the catalogue id and all four aliases answer `400 Invalid model or
alias: "openai/gpt-6-luna:classic"`; the id in that error, the `model` field of
the provider's own answer (`gpt-6-luna-classic`), the provider's registry entry
marked *"Classic API only … Answer free Classic API requests"*
(`nvidia/nemotron-3.5-lightning:classic`, `paidOnly: false`) and that entry's
public id and alias, and the provider's `gpt-5-nano` / `gpt-5.4-nano` aliases
all answer `404 … isn't on the Classic API`. The same `400` came back on
`POST /openai`, `POST /openai/chat/completions` and both `GET` forms, so it is
neither a method nor a path problem.

**So the configured alias is not wrong and no configuration change can fix
it.** `openai-fast` is the provider's only published id; the provider's alias
table resolves it to an id the same API does not carry. That is the provider's
defect, and the identifier that would work cannot be derived from anything the
provider publishes. The client is left configured as documented.

The provider's own public source agrees: in `shared/registry/text.ts` the
alias `openai-fast` belongs to `openai/gpt-5-nano` and `gpt-oss*` to
`openai/gpt-oss-20b` (both `paidOnly: true`), the only Classic-specific entry
is `nvidia/nemotron-3.5-lightning:classic` (`paidOnly: false`, *"Answer free
Classic API requests"*, and answered `404` anyway), and the id the live Classic
resolver insists on — `openai/gpt-6-luna:classic` — appears nowhere in the
provider's registry at all. The Classic API is not refusing a valid name; it
is refusing a name its own registry does not contain.

**No zero-cost hosted route was found.** The alternatives were checked rather
than assumed, and none of them is an OpenAI-shaped endpoint reachable without a
paid key: the provider's current API (`gen.pollinations.ai`) requires an
account key and meters usage; GitHub Models' inference hosts are a placeholder
and a name that does not resolve; AI Horde's anonymous tier has no
OpenAI-shaped chat endpoint and, when a job was submitted, queued it at
position ≈ 1000 with a wait of ≈ 1500 seconds; and every other keyless
provider probe answered `401` or `402`. No credential was requested, no account
was created, and nothing was spent. **P4 therefore remains open**: the gate's live
leg is still skipped with the reason `No operator asked for a live hosted model
call`, and the criterion's *credential the operator holds* is still missing.

**The operator's side of the gate was made complete, so the only thing left is
the credential.** The transport, the drill, the preview runtime and the
release gate now read the same four variables — `ETERNYX_HOSTED_BASE_URL`,
`ETERNYX_HOSTED_MODEL`, `ETERNYX_HOSTED_ALLOWED_HOSTS` and
`ETERNYX_HOSTED_API_KEY` — so an operator can point the agent at a provider
they hold a key for without touching a line of code. The release gate's live
leg previously pinned the default provider; it now reads the operator's
configuration like every other path does. Publisher-qualified model ids
(`openai/gpt-6-luna`) are accepted, because the transport could not address a
namespaced model at all before. The allow-list, the screen, the cache refusal
and the credential handling are unchanged: a host that is not allow-listed is
still refused, and a cached answer is still not a call.

## P5 · Secrets and transport, open

The gate is **open**. The work below is a slice that proves two of its three
halves against this repository and names the third.

The criterion says: "No credential is in a file, a log or an image; the link
to the outside is TLS, and the answer is keyed to a real identity." It is
proved by "a drill that reads the logs and the images and finds no
credential, and that refuses a plaintext connection and a foreign `Host`."

**What is done: the repository can now be read and it has nothing to hide.**
Until this slice there was no scanner, no log check and no image check, so
"there is no credential in the repository" was a claim. It is now a finding:

- **`src/secret-scan.mjs`** is the one place that decides what a credential
  looks like. It is a pure function over text and it never opens a file, a
  socket or a key. A finding is a rule, a file, a line and a column: **the
  value that matched is never part of a finding**, because a scanner that
  printed the secret would put it into the next log line and the next ticket.
- **`src/secrets-and-transport-drill.mjs`** runs that scanner over every file
  the repository tracks, over every file the build context leaves in, and
  over the published artifact, which is built into a temporary directory and
  read. It starts the **real** preview runtime with its **real** logger and
  makes a request carrying a credential in a header and in the query string,
  and it requires the log lines to exist and to be free of the credential. A
  positive control writes a synthetic credential to a temporary file and
  requires the scanner to find it, so a clean scan is never a scan that never
  looked.
- **The build context has a policy.** `.dockerignore` names the
  credential-bearing files — `.env` and `.env.*`, private keys,
  `credentials*`, `secrets*`, the local databases and the logs — and the
  drill reports which of those files are on the machine and that the policy
  keeps out. Their contents are never read.
- **The refusals are named and real.** The hosted provider, the channel
  delivery and the audit sink each refuse a plaintext endpoint with their own
  code (`HOSTED_TRANSPORT_REQUIRES_HTTPS`, `CHANNEL_REQUIRES_HTTPS`,
  `AUDIT_SINK_REQUIRES_HTTPS`) before a socket is opened, and the loopback
  operator workspace answers a request carrying somebody else's `Host` with
  `403 HOST_DENIED` while still answering the right `Host` with `200`.
- **The gate leg** is
  `no-credential-is-in-a-file-a-log-or-an-image-and-the-link-is-tls` in
  `src/release-acceptance.mjs`. It is offline, it runs on every release
  check, and it is not turned into a skip when it fails.

**What is not closed.**

- **The identity half is not proved here.** "The answer is keyed to a real
  identity" is proved by the real P2 drills against a hosted database
  (`the-identity-system-runs-on-a-real-database` and
  `one-mission-one-identity-one-ledger`), not by this drill. The drill names
  those proofs and reports `provedHere: false` rather than borrowing them.
- **A scan is not a guarantee.** It reads the working tree, the build context
  and the log lines of one process on one machine. It cannot see a secret
  that was committed and later removed, a secret that was encoded before it
  was written down, a credential inside a container image built elsewhere, or
  the logs of a deployment that is not this machine.
- **The `Host` refusal is not on the public edge.** The preview runtime sits
  behind a TLS-terminating proxy, so the refusal is proved on the operator
  workspace and on the surfaces that refuse an `Origin` and forwarding
  headers, not on the proxy's own edge.
- **There is no image.** There is no container definition yet, so the "image"
  half is proved against the published artifact and the build-context policy
  rather than against a built layer.

The full page is [secrets and transport](secrets-and-transport.md).

## P6 · Observability, open

The gate is **open**. The work below is a slice that turns a failure into a
page on this machine, and it names the half that is still a rehearsal.

The criterion says: "A failure at three in the morning is a page, not a
silence: logs, metrics and traces on the paths that matter, with alerts that
fire on the real failure." It is proved by "a drill that breaks the model
provider and the database in turn and shows the alert that fired and the
trace that named the cause."

**What is done: a failure is a page, and the page says what broke.**

- **The provider really breaks.** The real hosted provider adapter is
  pointed at an endpoint whose transport fails, so the call fails with the
  provider's own named refusal, `HOSTED_PROVIDER_CONNECTION_ERROR`. The real
  inference gateway records the failed call in its append-only event log, the
  real telemetry measures `inference.availability` at zero, and the real
  observability store raises a critical alert with `OBJECTIVE_BREACHED`.
- **The database really breaks.** A forged row is inserted straight into the
  audit database — never signed, with a payload hash that does not match its
  payload — and the chain stops recomputing at the entry it names. The
  telemetry measures `audit.integrity` at zero and the alert fires.
- **The silence is gone.** When the store that carries the lease is removed
  from the disk, no service-level alert fires, because an objective that
  cannot be measured is not an alert. The new watch treats a configured
  subsystem that stopped reporting as a fault, so the quiet becomes a page
  with the reason the telemetry gave. A subsystem nobody configured, and a
  subsystem with no data yet, are not faults and are not paged.
- **The trace names the cause.** `src/failure-trace.mjs` is a durable,
  append-only, hash-chained store of the spans of one failure. The cause is a
  code and a subsystem and never a value. `src/failure-watch.mjs` is the
  watch: it records the measurements, reads the alert list, decides what is a
  fault, declares the incident, and sends the page with the trace id in it.
  A fault is paged once; the repeats are counted and not sent.
- **The gate leg** is `a-failure-is-a-page-and-not-a-silence` in
  `src/release-acceptance.mjs`. It is offline, it runs on every release
  check, and it is not turned into a skip when it fails.

**First hosted slice: the trace store has a PostgreSQL form.**

- `db/hosted-failure-trace-candidate.sql` and the migration
  `20260106001300_hosted_failure_trace.sql` add the schema
  `eternyx_agent_trace`: `meta`, `spans` and `span_ends`, all carrying a
  tenant and an actor, all under forced row level security whose policy is an
  equality against the session's `app.tenant_id` and `app.actor_id` claims, so
  a missing claim is a denial and not a default-allow.
- The chain is a per-tenant, per-actor hash chain whose head is advanced in
  the same transaction as the row, guarded by a transaction-scoped advisory
  lock, and whose spans and ends are append-only in the schema itself. The
  end digest covers the detail, which the local store left out of it.
- `src/hosted-failure-trace.mjs` is the runtime over that schema: every
  operation binds the actor and the tenant, the cause is a code and a
  subsystem, and a PostgreSQL refusal keeps its own code.
- `src/hosted-failure-trace-acceptance.mjs` proves the slice on a real hosted
  PostgreSQL: the span opens, the end names the cause, the chain verifies, and
  another tenant can neither read nor list the trace.
- This slice does not change the gate, does not close the phase, and does not
  make the drill hosted: the drill still uses the local store.

**Second hosted slice: the watch remembers what it paged.**

- `db/hosted-watch-state-candidate.sql` and the migration
  `20260106001400_hosted_watch_state.sql` add the schema
  `eternyx_agent_watch` with one `fault_state` row per tenant, actor,
  objective and cause. The row carries the state of the fault, how many
  times it was seen, how many attempts were made, how many pages were
  delivered, when the next attempt is due and which incident belongs to it,
  under the same forced row level security as the trace.
- `src/failure-watch-state.mjs` is the runtime over that schema, and the
  in-memory store that the local rehearsal uses is the same interface.
- `src/failure-watch.mjs` now keeps its state in that store, so a watch that
  restarts does not page a fault it already paged. A page that cannot be
  delivered is retried with an exponential backoff and a bounded attempt
  budget instead of being lost. A fault that clears closes its incident when
  the objective is measurably back inside its target, forgets its state, and
  is armed again for the next failure.
- `src/hosted-watch-state-acceptance.mjs` proves the slice on a real hosted
  PostgreSQL: the state is written, read back, seen by the store that
  replaces it, hidden from another tenant, and honoured by two watches that
  take turns.
- The watch still pages through the drill's own envelope and the incidents
  still live in the local observability store, so this slice does not make
  the paging path hosted.

**Third hosted slice: the observability store and the runtime that reads it.**

- `db/hosted-observability-candidate.sql` and the migration
  `20260106001500_hosted_observability.sql` add the schema
  `eternyx_agent_observability`: `measurements`, `incidents`, `incident_events`
  and `observability_meta`, all under the same forced row level security as the
  trace and the watch state. The incident events are append-only in the schema
  itself and the chain head is advanced in the same transaction as the event.
- The state machine lives in the database, not in the caller: an incident is
  declared, acknowledged, noted, mitigated and resolved by functions that
  refuse the wrong transition, and a resolution is refused unless the latest
  measurement for that objective is inside its target and inside its window
  (`INCIDENT_RESOLUTION_UNVERIFIED`, `INCIDENT_RESOLUTION_STALE`,
  `INCIDENT_NOT_ACKNOWLEDGED`).
- `src/hosted-observability.mjs` is the runtime over that schema. It records a
  measurement, computes the error budget and the burn rate from the stored
  measurements, raises the alert list, and runs the incident workflow. A
  PostgreSQL refusal keeps its own code.
- `src/hosted-telemetry.mjs` measures the hosted system. It measures
  `lease.exclusivity` from the hosted lease's own chain, and reports the other
  five objectives as unmeasured with the reason `the store is not configured`,
  which the watch deliberately does not treat as a fault.
- `src/failure-watch-runtime.mjs` is the runtime that ties it together: it
  measures, sweeps the watch, and closes what recovered, and it takes its
  stores, its measurement source and its page route as arguments so it can be
  run against a rehearsal database or a deployment.
  `src/failure-watch-runtime-cli.mjs` is its entry point; without a configured
  pager route it refuses rather than pretending to page.
- `src/hosted-failure-watch-acceptance.mjs` proves the slice on a real hosted
  PostgreSQL: the measurement is hosted, the fault declares a hosted incident,
  the page carries the cause, the durable dedupe suppresses the second sweep,
  the hosted trace chain and the hosted incident chain both verify, the hosted
  watch state is written, and a recovered fault closes its incident.
- `src/observability-collector.mjs`, `src/mission-acceptance.mjs`,
  `src/release-acceptance.mjs` and `src/system-telemetry-cli.mjs` now await the
  measurement recorder, so a hosted store and a local store are both on the
  same path.
- This slice does not close the gate: the page still goes to a stub route, the
  runtime is not supervised or deployed, only the lease has a hosted telemetry
  source, and the incident workflow is not on the escalation surface.

**What is not closed.**

- **The hosted database is not broken here.** The drill breaks the
  rehearsal plane's databases and not the hosted PostgreSQL; that is the
  host-database partition drill's job and it stays a named boundary.
- **The page goes to a stubbed webhook,** not to a pager service. The page is
  now raised on the real escalation surface, so the surface owns the queue,
  the dedupe, the attempt budget, the chain and the screening of the
  evidence, and the reason it carries is one the surface knows — but the
  transport behind it is still a stub, and the queue is still a local file.
- **There is no trace propagation.** No OpenTelemetry exporter, no context
  carried between processes: the trace is a durable local record of the spans
  of one failure.
- **There is no central log aggregator.** The logs the drill reads are the
  gateway's own append-only event log and the observability incident chain.
- **Nothing here closes an incident,** because closing one is a decision a
  human makes.
- **The hosted trace is not yet signed or anchored,** so it detects an edit
  and a rewritten chain but not a tail truncation and not a rewrite by a
  writer that recomputes the whole chain.
- **The hosted trace and the hosted watch state are on a runtime path now, but
  that runtime is not supervised.** `src/failure-watch-runtime.mjs` opens the
  hosted trace, the hosted watch state and the hosted observability store and
  sweeps them; no process runs it continuously, and the hosted paging route and
  the real pager are still named boundaries.
- **Only the lease has a hosted telemetry source.** The queue, the gateway, the
  audit chain and the cost ledger are still measured from local stores, so the
  hosted watch measures one objective and names the rest as unconfigured.

The full page is [observability drill](observability-drill.md).

**Fourth slice: the page is raised on the escalation surface.**

- `src/failure-watch-escalation.mjs` is the route from the watch to the
  surface. A page is not a message: it is an escalation with a reason, a
  subject, screened evidence, an attempt budget, a hash chain and an
  operator-only way out. The watch's two failures now have reasons the
  surface knows — `SERVICE_LEVEL_BREACHED` for an objective outside its
  target and `SUBSYSTEM_SILENT` for a configured subsystem that stopped
  reporting — so the page is a promise the surface keeps rather than a body
  it cannot classify.
- The evidence travels as a plain object and is inspected as the exact bytes
  it serialises to, so the screening is the same screening and the digest is
  the digest of what was inspected. A record the guard quarantines is
  withheld entirely: the body carries the reason and the digest and not the
  bytes.
- The drill no longer builds its own envelope. It raises all three of its
  pages on the surface and the real channel transport carries the body the
  surface built, and the drill reports the surface's own chain and evidence
  alongside the pages.
- `src/failure-watch-runtime.mjs` takes an `escalation` option, so the
  hosted runtime can page through the surface instead of through a
  caller-supplied function.
- `npm run failure-watch:escalation` raises one page on a rehearsal surface
  and prints the escalation, the screened evidence and the chain.

**What this does not close.**

- **The queue is still a local file.** The surface that carries a page is a
  local SQLite store, not a hosted queue, and the hosted runtime has no
  hosted escalation surface to open.
- **The transport is still a stub.** A page the channel accepted is a message
  a channel accepted, not a message a human read.
- **Nothing closes a page.** The surface closes an escalation only with the
  operator key, and no operator key is held by any automation in this
  repository.

The full page is [failure watch escalation](failure-watch-escalation.md).

## How the gates are worked

Each gate is a vertical slice, in the same order as every other slice in
this repository:

1. a module with one job and one owner of its truth;
2. tests that fail when the job is not done, including the refusals;
3. a document that says what the slice does and **what it does not close**;
4. a leg in the release gate that proves the slice against something real;
5. the full suite, and the gate, and then the commit.

A gate is closed when its drill passes against something real. It is not
closed because a document says so, and it is not closed because the code
looks right.

## What this does not close

- **Three gates are closed, four are not.** P4 to P7 are named, not done. The
  runtime is still a sandboxed preview with one local SQLite file for its
  working state, and the planning still runs on a laptop's model by default. The
  mission's threads, evidence, charges and audit entries live in a hosted
  database, and so do a person's memory, the money, one derived status for the
  mission itself, the supervision of a worker that died, and the restore of
  all six planes with the published rollback rehearsed — that is P3, and it is
  closed on its own criterion. It is closed on the *state*, not on the
  product: the agent is still not deployed, the ledger still settles only what
  the agent claimed, and a restored plane cannot yet be operated on by the
  runtime that names its own schema.
- **An identity store is not a hosted identity provider.** The accounts and
  sessions are real and the proof is against a real database, but there is no
  email confirmation, no recovery channel, no multi-factor step and no
  federated sign-in. The reset token has to reach a person by some other
  means. See [identity](identity.md).
- **The identity proof ran against the rehearsal database.** The managed
  development database, not the canonical project, unless the operator names
  the canonical one explicitly.
- **A service is not a deployment.** Binding one interface, answering a
  health probe and logging a request do not make a system reachable, secure
  or operable in the world. The transport in front of it — TLS, the proxy,
  the secret store, the alert routing — is P5 and P6, and both are open.
- **The liveness and readiness answers are honest but narrow.** They report
  what this process can do. They do not check that the model provider answers
  today, that the database is reachable now, or that the queue is draining.
  A dependency that is down still passes `/api/health`; that is what
  `/api/ready` is for, and it is deliberately conservative.
- **The request log is not observability.** One JSON line per request is a
  record, not a metric, not a trace and not an alert. Nothing here pages
  anybody at three in the morning.
- **The planning still runs on a laptop's model by default.** The hosted
  provider path covers chat and — since this slice — the agent's planning,
  and both are opt-in. Production planning needs a chosen provider **and a
  credential the operator holds**, which is P4 and which this repository does
  not do: the live call runs on the provider's anonymous tier, and the drill
  says so rather than rounding it up.
- **Nothing here was proved against a provider's credential.** The drills in
  this repository run against local stores and a local model, and the hosted
  call that does leave the machine runs on an anonymous tier. A condition
  that needs a provider's credential is recorded as not proved, not as
  passed.
