# Point-in-time recovery

## What this is

A backup that can be replayed is not the same claim as a backup that can be
replayed *to a moment*. The hosted backup drill proves the Agent's own schema
round-trips into a second schema; it does not prove that the platform can put a
database back to a chosen instant and stop there. That is what point-in-time
recovery (PITR) is, and it was the one readiness condition assumed to need the
managed provider's restore console.

`src/hosted-pitr-drill.mjs` does not need a provider. It provisions a real
PostgreSQL cluster on the machine, turns on WAL archiving, takes a base backup
with the platform's own `pg_basebackup`, writes rows on either side of a chosen
moment, and then restores the base backup plus archived WAL to that moment —
twice, to two different moments — and reads the rows back.

The two restores are the point. A restore to a later moment must include a row
written after the base backup, which is only possible if the archived WAL was
replayed on top of the base backup. A restore to an earlier moment must exclude
that row while keeping the row that predates the base backup, which is only
possible if the recovery target is honoured and not treated as "replay
everything". In both, a row written after the target must be absent, and the
server must have promoted out of recovery rather than paused.

## What it proves

Against a PostgreSQL server the drill started itself:

| Check | What it means |
|---|---|
| `baseBackupTaken` | `pg_basebackup` produced a consistent starting point |
| `midRowCameFromWalReplay` | the row written after the base backup appeared only after archived WAL was replayed |
| `afterTargetExcluded` | the row written after the target moment was absent from the restore |
| `promotedOutOfRecovery` | the restored server left recovery instead of pausing at the target |
| `earlierTargetHonoured` | a restore to an earlier moment had the base row and neither later row |
| `beforeBaseRowPreserved` | the row that predates the base backup survived the earlier restore |

`localVerified` is true only when every check is true, and the drill is `passed`
only when `localVerified` is true. On a machine with no PostgreSQL server
binaries it is `skipped`, never `passed`, because a drill that could not run
closes no limitation.

## Running it

```
npm run pitr:drill
npm run pitr:drill -- --keep
```

`--keep` leaves the work directory behind for inspection. The drill needs no
connection string and no provider credential: it starts its own server.

## What this does not close

The drill restores a cluster it created and not the managed hosted database, so
it proves the recovery procedure against a real engine and not that a provider's
restore console was exercised. That distinction is why the readiness verdict
keeps two conditions apart: `point-in-time-recovery`, which this drill closes,
and `managed-point-in-time-restore`, which needs a provider-issued restore and
stays a named boundary. Beyond that, the drill restores into a fresh data
directory on the same machine, so it does not prove a restore across hosts or
regions; and it does not prove the WAL archive is durable off the machine, only
that it was replayed from a directory on it.

What this does not close: the managed provider's own restore path, a restore
across hosts or regions, and the off-machine durability of the WAL archive.
