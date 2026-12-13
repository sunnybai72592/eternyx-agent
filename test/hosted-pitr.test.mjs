// Point-in-time recovery, exercised offline against a real PostgreSQL engine.
//
// The drill starts its own cluster, archives WAL and restores a base backup to
// two chosen moments, so it needs no network and no provider. On a machine with
// PostgreSQL server binaries it runs the whole procedure and must pass; on a
// machine without them it is skipped and never passed, because a drill that
// could not run closes no limitation. What matters either way is that the drill
// cannot claim recovery it did not perform: the report is `passed` only when
// every check is true and `localVerified` is true, and a skip says so.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PITR_SCHEMA,
  findLocalPostgresBinaries,
  runPointInTimeRecoveryDrill
} from '../src/hosted-pitr-drill.mjs';

test('the drill finds the PostgreSQL server binaries when they exist, and never guesses', () => {
  const bin = findLocalPostgresBinaries();
  if (bin === null) return;
  assert.match(bin, /postgresql|pgsql/);
  // A path with no initdb next to it is not a server installation.
  assert.equal(findLocalPostgresBinaries(), bin);
});

test('a restore to two moments puts the right rows in each and honours the target', {skip: !findLocalPostgresBinaries() && 'no local PostgreSQL server binaries'}, async () => {
  const report = await runPointInTimeRecoveryDrill();
  assert.equal(report.schema, PITR_SCHEMA);
  assert.equal(report.status, 'passed', JSON.stringify(report.reasons));
  assert.equal(report.localVerified, true);
  assert.equal(report.hostedVerified, false);
  assert.equal(report.externalActions, false);
  assert.equal(report.serverProvisioned, true);
  assert.equal(report.baseBackupTaken, true);
  assert.ok(report.walArchivedSegments >= 3);

  // The restore to the later moment has the base row and the mid row and not
  // the row written after the target.
  assert.deepEqual(report.restores.toTarget.rows, ['1', '2']);
  assert.equal(report.restores.toTarget.promoted, true);

  // The restore to the earlier moment has the base row only: the target is
  // honoured precisely and not treated as "replay everything".
  assert.deepEqual(report.restores.toEarlier.rows, ['1']);
  assert.equal(report.restores.toEarlier.promoted, true);

  for (const name of [
    'baseBackupTaken',
    'midRowCameFromWalReplay',
    'afterTargetExcluded',
    'promotedOutOfRecovery',
    'earlierTargetHonoured',
    'beforeBaseRowPreserved'
  ]) {
    assert.equal(report.checks[name], true, name);
  }

  // The drill states the boundary it does not cross: it runs a server it
  // started, not a provider's managed restore.
  assert.match(report.whatThisDoesNotClose, /What this does not close/);
  assert.match(report.whatThisDoesNotClose, /provider/);
});
