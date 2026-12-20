# The mission plane

The Muse thread store (`src/muse/thread-store.mjs`) is one SQLite file on one
machine. That is a conversation's source of truth only while the machine is
running and the file is there: a process that stops takes the thread with it,
a second host cannot read it, and nothing that a mission spent or decided can
be joined back to the mission that spent or decided it.

This is the hosted plane that replaces it for the agent's own record.

* `src/muse/hosted-thread-store.mjs` — the store, over a hosted PostgreSQL.
* `db/mission-candidate.sql` — the reviewed SQL, not a deployed migration.
* `supabase/migrations/20260106000600_agent_mission.sql` — the hosted
  migration generated from that candidate, and its manual rollback beside it.
* `src/hosted-mission-drill.mjs` — the drill, against a real database.
* `src/hosted-mission-cli.mjs` — the operator entry point.
* `test/hosted-mission-plane.test.mjs` — the offline half.

## What it keeps

**One mission id joins everything.** A mission carries one id, and the thread,
the turns, the evidence, the charges and the audit entries all carry it. The
mission id of a Muse thread is its thread id unless the caller names another
one, and it is the same value the cost ledger, the audit chain and the gateway
already speak (`src/mission-identity.mjs`).

**The history is evidence, not a transcript.** A turn is appended with the
next sequence number of its mission, and each turn commits to its predecessor
with the same hash rule the local store uses — the rule itself is exported from
`src/muse/thread-store.mjs` and imported here, so the two stores cannot drift.
`verify()` recomputes the chain from the stored bodies and reports `SEQ_GAP`,
`BROKEN_LINK` or `HASH_MISMATCH` when the history was edited.

**Two hosts may append at once.** The sequence number and the previous hash
are read and written inside one transaction, under a transaction-scoped
advisory lock, so two hosts cannot claim the same number.

**A replay does not charge or record twice.** A charge carries the caller's
key and a unique constraint on it; an audit entry carries an idempotency key
and one too. The second attempt returns the first charge and the first entry
rather than adding a second one. This is the property that makes a restart
safe, and it is the reason the drill replays the work instead of only reading
it.

**The scope holds.** Every read and write names an actor and a tenant, and a
turn written in one scope is invisible in another. The scope is always bound
as a parameter and never interpolated into the statement text.

## The drill

```
npm run hosted:mission:rehearsal
```

The drill opens the plane against a real hosted PostgreSQL and:

1. runs the agent — the real orchestrator, the real gateway, the real
   executor — against the hosted store, on a plan that pauses for an approval;
2. grants the approval with the exact typed confirmation and finishes the run;
3. charges the mission and records an audit entry;
4. closes the connection that ran the mission and never reopens it;
5. opens a **second connection**, as a second host, and reads the same mission
   back: the thread, the turns, the hash chain, the charges and the audit
   entries are all still there and are the same ones;
6. replays the work from the second host: the approval cannot be granted
   twice, the charge is not charged twice and the audit entry is not recorded
   twice.

The drill leaves the database as it found it. The mission rows are deleted by
the cascade, and a schema the drill created is dropped again.

## The orchestrator works over it

The orchestrator used to call its store synchronously, which a network store
cannot answer. Every store call is now awaited, which costs a local store
nothing and lets the same orchestrator run against the hosted plane.
`start` and `status` are therefore promises, and the callers that use them —
`src/muse/triggers.mjs`, the console, the preview and the CLI — await them
too.

## What this does not close

The plane is a plane of record, not a deployment. It does not make the agent's
own process restartable: a scheduler, a supervisor and a rollout are a
different gate. It does not make the agent's **memories** hosted — the
episodes the agent recalls are still in a local SQLite file, so this slice did
not close the deployment gate P3. It does not encrypt the rows at rest, it does
not replicate, it has no retention or purge policy for a mission a person
asked to be forgotten, and it is not a general ledger: the charges here are
the mission's own record of what it spent, not the settlement of the cost
ledger in `src/cost-ledger.mjs`, and reconciling the two is still the work of
`reconcileMissionCost`. A single connection is a single writer; two writers
are safe for the chain and the charge key, but the ordering of two different
kinds of write is still decided by the database's own clock.

The drill uses the rehearsal database, not the canonical project, unless the
operator names the canonical one, and the release gate still reports
`productionReady: false`.
