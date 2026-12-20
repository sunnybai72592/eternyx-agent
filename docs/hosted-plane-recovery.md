# Hosted plane recovery, restore and rollback

The Agent's hosted state is spread over six planes: the mission thread, the
execution state, the personal memory, the cost ledger, the mission lifecycle
and the supervision of the work. P3.6 proved that a dead worker is noticed and
that its work is never done twice. This is the slice that proves the state
itself can be **put back**: that a whole mission — every plane of it — can be
captured, restored into a second schema, compared with the source row by row,
and that the *published* rollback really removes a plane and that the
published migration really brings it back.

## What it does

* `src/muse/hosted-plane-recovery.mjs` — the rules, as pure functions. It
  names the six planes, derives the name of a restored copy, builds the
  statements that create a restored copy and copy the rows into it, builds the
  statement that compares one table of a plane with its restored copy, and
  rewrites the *published* migration and rollback so that they act on a probe
  schema the drill owns.
* `src/hosted-plane-recovery-drill.mjs` — the live drill. It puts one mission
  into all six planes of the rehearsal database, restores each plane into
  `eternyx_agent_restore_<stamp>_<plane>`, compares every table of the source
  with the same table of the restored copy (the same number of rows and the
  same bytes, over a digest of the rows in a fixed order), compares the
  references between the tables, rehearses the published rollback on
  `eternyx_agent_probe_<stamp>`, and then removes only its own rows and its
  own schemas and verifies that it did.
* `src/hosted-plane-recovery-cli.mjs` — the operator entry point.
* `test/hosted-plane-recovery.test.mjs` — the offline half: the rules, the
  refusals, the published artifacts, and the honesty of the drill's report.

## How it is run

```
node src/hosted-plane-recovery-cli.mjs --target=rehearsal
npm run hosted:restore:rehearsal
npm run hosted:restore:supabase
```

The drill prints one JSON report and nothing else. The report carries no
credential: the connection's endpoint is redacted to host, port and database.

## The two things that are proved

**A restore is parity.** For every table of every plane, the restored copy
must hold the same number of rows as the source and the same digest over the
rows themselves. A row that was changed, lost or gained is a different
digest, not a row count that happens to match. The references between the
tables are compared as well: a copy of the rows without the references is a
set of loose values, and it does not count as a restore.

**A rollback is the published file.** The rehearsal acts on the files that
will actually be run — `supabase/migrations/<plane>.sql` and
`supabase/rollback/<plane>.down.sql` — rewritten so that they act on a probe
schema the drill owns and on nothing else. The published migration must
create the plane, the published rollback must remove it together with its
rows, and the published migration applied again must bring the plane back
empty. The published files are never edited and never re-authored.

## What this does not close

This slice proves that the *state in the database* can be put back. It does
not close these:

* **A restored copy is not yet a plane the runtime can be pointed at.** The
  runtime's stores name their own schema in their own code, so a restored
  copy under another name cannot be operated on by that same code until the
  runtime is told where to look. The parity proof says the bytes are the
  bytes; it does not say the runtime can be pointed at them.
* **A rollback removes the data inside the schema.** It is undone only by
  re-applying the migration, and then only with what a fresh backup holds.
  The rehearsal proves the mechanism, not the retention of the data.
* **No backup is scheduled and no backup is kept.** The drill captures a
  backup and throws it away. There is still no retention policy, no schedule
  and no second copy held elsewhere.
* **No restore time is measured.** The drill restores a mission's worth of
  rows, not a database's worth, so it says nothing about how long a restore
  takes at scale.
* **The effects the mission produced are not restored.** The drill proves
  that the *state* is in the database can be put back; it does not prove that
  a file the mission wrote, or a provider call it made, still exists
  somewhere else.
* **It does not run against the canonical project unless an operator says
  so**, and the release gate still reports `productionReady: false`.

## Where it sits in the gate

This is the seventh slice of P3 · Durable state. All seven of its
sub-requirements are now independently proved, and the gate closed on its own
criterion — the state is durable and shared — not on the product.
