# A managed provider's own restore

## What this is

The point-in-time recovery drill (`docs/point-in-time-recovery.md`) proves the
recovery procedure on a PostgreSQL cluster it starts itself. That is real engine
behaviour, but it is not the same claim as a provider putting the managed
database back to a chosen moment. That second claim is the readiness condition
`managed-point-in-time-restore`, and it is a provider action: it needs a
provider token and a project whose branches may be created.

`src/hosted-managed-restore-drill.mjs` performs that action and verifies the
result. It writes a marker row to the database it was given, records the
database's own clock as the restore target, writes a second row strictly after
the target, and then asks the provider to create a branch from that target. A
branch from a timestamp is the provider's restore: a new database seeded from
the parent's state at the chosen moment, not a copy of the parent as it is now.

It connects to the restored branch and reads the probe table back. Three things
must hold, and each is a check in the report:

| Check | What it means |
|---|---|
| `markerPresent` | the row written before the target survived the restore |
| `laterRowExcluded` | the row written after the target did not, so the target was honoured |
| `sourceUntouched` | the parent branch still holds both rows, so the restore did not mutate what it copied |

It also records `restoreIssued` (the provider returned a branch),
`restoredBranchReached` (the restored database accepted a connection and
answered), `branchCleanedUp` and `probeTableDropped`. A drill that leaves a paid
branch running has not finished its job, so a failed cleanup is not a pass even
when the restore itself was correct.

## Running it

```
NEON_API_KEY=... NEON_PROJECT_ID=... DATABASE_URL=... npm run restore:drill
```

The token is read from the environment and never from an argument. With any of
the three missing the drill is `skipped` with a reason and the process exits
zero, because a drill that could not run closes no limitation. It exits
non-zero only when the drill ran and did not verify the restore.

The drill leaves the project as it found it: it deletes the branch it created
and drops its probe table, and only drops the table when it created it.

## How it is tested

The live path needs a provider token, so the test drives the same code through
an injected `request` function and an injected SQL runner
(`test/hosted-managed-restore.test.mjs`). The test proves the drill cannot pass
by accident: it is skipped with no credential, failed when the restored branch
still holds the row written after the target, failed when the marker is missing,
failed when the source was mutated, failed when the restored branch is
unreachable, failed when the provider returns no branch, and failed when it
leaves its branch behind. The passing case asserts that the restore request
carries the recorded timestamp and the parent branch, and that the credential
never appears in the report.

## In the release gate

The gate runs the drill only when `NEON_API_KEY` and `NEON_PROJECT_ID` are both
present. With them missing the leg is `skipped` with `NO_PROVIDER_CREDENTIALS`
and `managedPointInTimeRestoreVerified` stays `false`, so the readiness verdict
keeps naming the condition as a blocker. When the drill runs and verifies, the
leg passes and the flag is set from the drill's own result.

What this does not close: it proves one provider's restore of one branch on one
project, so it says nothing about a second provider or a second region; it
verifies the rows it wrote and not the whole database, so a partial restore
elsewhere would not be seen; it does not measure how long the restore took or
what it cost; and it does not prove that a restore requested during an incident
would succeed, only that one requested now did.
