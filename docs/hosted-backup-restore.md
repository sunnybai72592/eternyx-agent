# A hosted backup, and a mission that comes back

The supervised runtime is the durable backend of the Agent: reviewed
objectives, per-task checkpoints, a cancellation ledger and two fixed running
slots. Until now that runtime was durable only in the sense that it lived in a
local file, and the release gate proved that a mission could be restored from
a copy of that file. A copy of a local file is not a backup of a hosted
database, and a restore that never touched a hosted database proved nothing
about the platform that holds the Agent's state.

`src/hosted-backup.mjs` closes that gap against a real hosted PostgreSQL. It
takes a reviewed mission to the mid-flight state on the hosted database, takes
a logical backup of the Agent's own schema there, restores that backup into a
second schema on the same hosted database, and then runs the reviewed restore
acceptance against the restored copy. The mission in the restored copy resumes
through an explicit reviewed resume, the task that was already verified is
not verified again, and the mission completes with the reviewed result.

The backup is taken with the platform's own SQL. There is no dump tool and no
new dependency: the schema is captured from the live catalogue, the rows are
copied out with the platform's own copy command, and the restore replays the
catalogue into a new schema and copies the rows back. A backup that cannot be
replayed is not a backup, so the restore is not assumed to work: the restored
copy is compared with the source before anything continues.

## The negative controls are the point

A test that cannot fail is not a test. Two things have to be refused, and each
of them is refused by the thing that should refuse it:

- a restore whose checkpoint disagrees with the reviewed graph cannot complete
  the mission. The receipt is changed in the restored copy and the completion
  is attempted with it; the server refuses the completion, because the server
  recomputes the expected output of the reviewed task and compares;
- a restore that is not allowed to name its target is refused before it
  touches the database. The name of the restored schema is derived from a
  value the caller controls and is checked rather than trusted, and the drill
  refuses a host that is not the canonical project and refuses the platform
  stand-in on the canonical host.

## What was actually proven

On the canonical project `devnstkszrtftfvcunwo`, over the pooled route and a
verified TLS channel, and on the managed rehearsal database:

- a reviewed mission was created, approved, claimed and given its first
  durable checkpoint, and was left mid-flight with a running claim;
- the backup captured the live schema: four tables, eleven functions and the
  rows, including the mid-flight mission and its checkpoint;
- the restore replayed that schema into a second schema on the same hosted
  database, copied the rows back, and the restored mission matched the source
  row by row, with the same graph digest, the same review digest and the same
  claim;
- the restored checkpoint was byte for byte the checkpoint that came out of the
  backup;
- the claim became interrupted, never cancelled and never a completed result;
- the mission continued only through an explicit reviewed resume, and the new
  claim took it;
- the task that had already been verified was not verified again: the
  restored copy held exactly one checkpoint when the resume began and exactly
  two when it ended, and the first was still the one from the backup;
- the mission completed with the reviewed result, recomputed by the server
  from the reviewed graph;
- a tampered restore could not complete the mission.

The mission, the restored schema and the identity the drill provisioned are
removed when the run ends, in a `finally` block, so both databases are left
as they were found. One thing was found on the way: a slot row is deleted by
the cascade when the objective it holds is deleted, so the drill releases the
slot before it removes the mission, and a database that has lost its slots has
lost its capacity to run.

The release gate records the offline half of this as
`hosted-backup-restore-path-is-guarded-and-honest`, and
`test/hosted-backup.test.mjs` holds the plan, the refusals and the negative
control in place.

## What this does not close

- This is a logical backup of the Agent's own schema, taken with the
  database's own SQL. It is not the platform's point-in-time recovery, and it
  is not a physical backup: the platform's own restore to a point in time, its
  retention window and its recovery time objective remain unproven, and the
  restore here lands in a second schema on the same database rather than on
  another machine.
- The restore was proven on one database, so a mission that survived a host
  loss was not proven. The drill restores in place; it does not move the
  state to a different machine, and the roadmap's durability measure, a
  mission surviving host loss with no lost verified step, is still open.
- The Agent's runtime still does not talk to the database. The supervised
  runtime runs against the local SQLite store, and the hosted lease is a
  rehearsal of the Postgres lease semantics rather than a client of a live
  one. This work proves that the hosted state can be backed up, restored and
  resumed; it does not make the runtime hosted.
- The release gate runs offline and cannot reach a hosted database, so the
  gate proves the shape of the path and its refusals, and the evidence that a
  hosted database was exercised lives in the release record. A future run of
  the gate must not be read as a claim that a database was exercised.
- The identity the drill provisions is written with the database credential
  and the drill's own credentials are the same ones the operator holds. The
  project has no key management, and there is no separation between the
  identity that writes the fixture and the identity that uses it.
- The backup is taken while the database is quiet, by a single operator, with
  no replication and no second copy. It is a drill, not a backup policy, and
  it says nothing about the behaviour of the platform under load or during an
  outage.
