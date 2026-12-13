# The hosted suite

## What this is

Five drills proved the system's contract on a hosted PostgreSQL, and each was
run by hand from its own operator entry point: the cross-host lease, the
supervised runtime, the backup and restore, the business acceptance, and the
tenant isolation. The release gate could therefore only report
`hostedVerified: false`, because nothing in the gate ever reached a hosted
database.

`src/hosted-suite-drill.mjs` runs all five against one connection and reports
them together, so the gate can measure them and the evidence is one record
rather than five terminal scrollbacks.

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
| rls | the tenant policy enforces under the platform's non-bypass `authenticated` role: a session claiming tenant A sees only A's row, a write for tenant B is refused by the policy's WITH CHECK, a cross-tenant update touches no row, a session with no claim sees nothing, and the same claim read as the owner sees both rows |

## What this does not close

The rehearsal target is a real hosted PostgreSQL and it is **not** the
canonical project, so the contract is proved on foreign infrastructure and not
on the deployment the system is meant to ship on. This does not close:

- the canonical-deployment question: the project the system ships on is not the
  database these drills ran against;
- the policy question: the lease, supervised, business and backup drills
  connect as the schema owner, so for those the refusals are the functions'
  and not a policy's; the rls drill does switch to a non-bypass role and
  proves the tenant policy enforces, but the claim it sets is an operator
  claim and not one derived from a signed token, and the policy under test is
  the reviewed candidate and not the deployed project's own policies;
- the identity question: there is no authenticated end user, so "who ran this"
  is the connection and not a person;
- the resilience question: there is no connection pool, no point-in-time
  recovery and no network partition between the hosts and the database;
- the production question: the release gate still reports
  `productionReady: false`, and it does so for these reasons and not because
  the suite did not run.
