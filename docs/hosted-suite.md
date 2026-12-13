# The hosted suite

## What this is

Four drills proved the system's contract on a hosted PostgreSQL, and each was
run by hand from its own operator entry point: the cross-host lease, the
supervised runtime, the backup and restore, and the business acceptance. The
release gate could therefore only report `hostedVerified: false`, because
nothing in the gate ever reached a hosted database.

`src/hosted-suite-drill.mjs` runs all four against one connection and reports
them together, so the gate can measure them and the evidence is one record
rather than four terminal scrollbacks.

## The rules

- It runs only when a connection is supplied. With no connection it returns a
  **skipped** report and never a passed one, because a gate that did not run
  closes no limitation.
- It runs the drills one at a time: each provisions and cleans up its own rows
  in the same schema, and a parallel run would contend.
- It reports the target it addressed and the project reference it found, so a
  rehearsal stand-in cannot be read as the canonical project.
- A single failing drill fails the suite, and the failure keeps the drill's own
  reason.
- `hostedVerified` is true only when every drill both passed and reported that
  it reached the database. A drill that failed cannot make it true.

## Running it

```
DATABASE_URL=postgresql://... npm run hosted:suite
```

or through the gate, which picks up `DATABASE_URL` when it is present:

```
npm run accept:release-local
```

## What was measured

Against a real hosted PostgreSQL 17.12 over `verify-full` TLS:

| Drill | What it proved |
|---|---|
| lease | two hosts contend for one tenant-scoped lease; the database refuses the contended acquisition, the expired renewal and the fenced-out host, and the event chain verifies |
| supervised | a mission completes through the hosted store with a slot released, cross-tenant access refused at every step, and a tampered receipt refused |
| business | an eight-task register reconciliation reaches a verified verdict while the drift control stays `not_verified` and no model is called |
| backup | a mid-flight mission is backed up, restored into a second schema, resumes and completes, and a tampered restore is refused |

## What this does not close

The rehearsal target is a real hosted PostgreSQL and it is **not** the
canonical project, so the contract is proved on foreign infrastructure and not
on the deployment the system is meant to ship on. This does not close:

- the canonical-deployment question: the project the system ships on is not the
  database these drills ran against;
- the policy question: the connection is the schema owner, so row level
  security is bypassed and the refusals proved here are the refusals of the
  functions and not of a policy;
- the identity question: there is no authenticated end user, so "who ran this"
  is the connection and not a person;
- the resilience question: there is no connection pool, no point-in-time
  recovery and no network partition between the hosts and the database;
- the production question: the release gate still reports
  `productionReady: false`, and it does so for these reasons and not because
  the suite did not run.
