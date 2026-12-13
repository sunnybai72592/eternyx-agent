// The managed-restore drill, exercised offline against a fixture provider.
//
// The drill's job is to close the one readiness condition a local engine cannot
// close: a provider's own restore. The live path needs a provider token, so the
// test drives the same code through an injected request function and an
// injected SQL runner. What matters is that the drill cannot pass by accident:
// it is `skipped` with no credential, `failed` when the restored branch still
// holds the row written after the target, `failed` when it leaves a branch
// behind, and `passed` only when the marker survived, the later row did not,
// the source was untouched and the cleanup happened.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MANAGED_RESTORE_SCHEMA,
  PROBE_TABLE,
  runManagedRestoreDrill
} from '../src/hosted-managed-restore-drill.mjs';

const CONNECTION = 'postgresql://probe:secret@db.example.com:5432/neondb';
const RESTORED = 'postgresql://probe:secret@restored.example.com:5432/neondb';

function fakeProvider({failDelete = false} = {}) {
  const calls = [];
  const request = async ({method = 'GET', path, body = null}) => {
    calls.push({method, path, body});
    if (method === 'GET' && /\/branches$/.test(path)) {
      return {branches: [{id: 'br-main', default: true}, {id: 'br-other', default: false}]};
    }
    if (method === 'POST' && /\/branches$/.test(path)) {
      return {
        branch: {id: 'br-restored'},
        connection_uris: [{uri: RESTORED}]
      };
    }
    if (method === 'DELETE') {
      if (failDelete) throw Error('PROVIDER_HTTP_500');
      return null;
    }
    throw Error('UNEXPECTED_REQUEST ' + method + ' ' + path);
  };
  return {request, calls};
}

function fakeSql({restoredRows = '1', sourceRows = '1,2', unreachable = false} = {}) {
  const log = [];
  const sql = (url, statement) => {
    log.push({url, statement});
    if (unreachable && url === RESTORED) throw Error('connection refused');
    if (statement.includes('clock_timestamp')) return '2026-01-01T00:00:00.000000Z';
    if (statement.startsWith('SELECT COALESCE')) return url === RESTORED ? restoredRows : sourceRows;
    return '';
  };
  return {sql, log};
}

const run = (options) => runManagedRestoreDrill({settleMs: 0, waitMs: 0, now: () => 1700000000000, ...options});

test('the drill is skipped, not passed, when a credential is missing', async () => {
  for (const [missing, reason] of [
    ['apiKey', 'NO_PROVIDER_TOKEN'],
    ['projectId', 'NO_PROVIDER_PROJECT'],
    ['databaseUrl', 'NO_HOSTED_CONNECTION']
  ]) {
    const provider = fakeProvider();
    const statement = fakeSql();
    const options = {apiKey: 'token', projectId: 'proj', databaseUrl: CONNECTION, request: provider.request, sql: statement.sql};
    options[missing] = null;
    const report = await run(options);
    assert.equal(report.status, 'skipped', missing);
    assert.deepEqual(report.reasons, [reason], missing);
    assert.equal(report.hostedVerified, false, missing);
    // A skipped drill touches nothing: no provider call and no SQL.
    assert.equal(provider.calls.length, 0, missing);
    assert.equal(statement.log.length, 0, missing);
  }
});

test('a verified restore passes, and the request carries the chosen moment and the parent branch', async () => {
  const provider = fakeProvider();
  const statement = fakeSql();
  const report = await run({apiKey: 'token-abc', projectId: 'proj', databaseUrl: CONNECTION, request: provider.request, sql: statement.sql});

  assert.equal(report.schema, MANAGED_RESTORE_SCHEMA);
  assert.equal(report.status, 'passed', JSON.stringify(report.reasons));
  assert.equal(report.hostedVerified, true);
  assert.equal(report.externalActions, true);
  assert.equal(report.targetAt, '2026-01-01T00:00:00.000000Z');
  assert.deepEqual(report.restoredRows, ['1']);
  for (const name of ['restoreIssued', 'restoredBranchReached', 'markerPresent', 'laterRowExcluded', 'sourceUntouched', 'branchCleanedUp', 'probeTableDropped']) {
    assert.equal(report.checks[name], true, name);
  }

  // The restore is asked for at the recorded moment and from the default
  // branch, and not from "whatever the project is now".
  const created = provider.calls.find(call => call.method === 'POST');
  assert.equal(created.body.branch.parent_id, 'br-main');
  assert.equal(created.body.branch.parent_timestamp, '2026-01-01T00:00:00.000000Z');

  // The probe table is created and dropped, and the branch is deleted, so the
  // drill leaves the database and the project as it found them.
  assert.ok(statement.log.some(entry => entry.statement.startsWith('CREATE TABLE IF NOT EXISTS ' + PROBE_TABLE)));
  assert.ok(statement.log.some(entry => entry.statement === 'DROP TABLE IF EXISTS ' + PROBE_TABLE));
  assert.ok(provider.calls.some(call => call.method === 'DELETE' && call.path.endsWith('/branches/br-restored')));

  // The credential never appears in the report.
  assert.equal(JSON.stringify(report).includes('token-abc'), false);
  assert.equal(JSON.stringify(report).includes('secret'), false);
  assert.match(report.whatThisDoesNotClose, /What this does not close/);
});

test('a restored branch that still holds the later row is a failure, never a pass', async () => {
  const provider = fakeProvider();
  const statement = fakeSql({restoredRows: '1,2'});
  const report = await run({apiKey: 'token', projectId: 'proj', databaseUrl: CONNECTION, request: provider.request, sql: statement.sql});
  assert.equal(report.status, 'failed');
  assert.equal(report.hostedVerified, false);
  assert.equal(report.checks.markerPresent, true);
  assert.equal(report.checks.laterRowExcluded, false);
  assert.ok(report.reasons.includes('MANAGED_RESTORE_CHECKS_FAILED'));
  // The branch is still cleaned up even though the drill failed.
  assert.equal(report.checks.branchCleanedUp, true);
});

test('a restored branch without the marker row is a failure', async () => {
  const provider = fakeProvider();
  const statement = fakeSql({restoredRows: ''});
  const report = await run({apiKey: 'token', projectId: 'proj', databaseUrl: CONNECTION, request: provider.request, sql: statement.sql});
  assert.equal(report.status, 'failed');
  assert.equal(report.checks.markerPresent, false);
  assert.deepEqual(report.restoredRows, []);
});

test('a restore that mutated its source is a failure', async () => {
  const provider = fakeProvider();
  const statement = fakeSql({sourceRows: '1'});
  const report = await run({apiKey: 'token', projectId: 'proj', databaseUrl: CONNECTION, request: provider.request, sql: statement.sql});
  assert.equal(report.status, 'failed');
  assert.equal(report.checks.sourceUntouched, false);
});

test('an unreachable restored branch fails with the reason kept', async () => {
  const provider = fakeProvider();
  const statement = fakeSql({unreachable: true});
  const report = await run({apiKey: 'token', projectId: 'proj', databaseUrl: CONNECTION, request: provider.request, sql: statement.sql});
  assert.equal(report.status, 'failed');
  assert.equal(report.checks.restoredBranchReached, false);
  assert.ok(report.reasons.some(reason => reason.startsWith('RESTORED_BRANCH_UNREACHABLE')), JSON.stringify(report.reasons));
});

test('a drill that leaves its branch behind does not pass, even when the restore was correct', async () => {
  const provider = fakeProvider({failDelete: true});
  const statement = fakeSql();
  const report = await run({apiKey: 'token', projectId: 'proj', databaseUrl: CONNECTION, request: provider.request, sql: statement.sql});
  assert.equal(report.checks.markerPresent, true);
  assert.equal(report.checks.laterRowExcluded, true);
  assert.equal(report.checks.branchCleanedUp, false);
  assert.equal(report.hostedVerified, false);
  assert.equal(report.status, 'failed');
  assert.ok(report.reasons.includes('MANAGED_RESTORE_NOT_CLEANED_UP'));
});

test('a provider that returns no branch is a failure and never claims a restore', async () => {
  const request = async ({method = 'GET', path}) => {
    if (method === 'GET' && /\/branches$/.test(path)) return {branches: [{id: 'br-main', default: true}]};
    if (method === 'POST') return {branch: null};
    return null;
  };
  const statement = fakeSql();
  const report = await run({apiKey: 'token', projectId: 'proj', databaseUrl: CONNECTION, request, sql: statement.sql});
  assert.equal(report.restoreIssued, false);
  assert.equal(report.status, 'failed');
  assert.ok(report.reasons.includes('PROVIDER_DID_NOT_RETURN_A_BRANCH'));
});

test('an empty branch list is a failure and no SQL is run against the database', async () => {
  const request = async () => ({branches: []});
  const statement = fakeSql();
  const report = await run({apiKey: 'token', projectId: 'proj', databaseUrl: CONNECTION, request, sql: statement.sql});
  assert.equal(report.status, 'failed');
  assert.ok(report.reasons.includes('PROVIDER_BRANCH_LIST_EMPTY'));
  assert.equal(statement.log.length, 0);
});

test('the managed restore is a gate leg and its flag feeds the readiness verdict', async () => {
  // The drill only closes a readiness condition if the gate runs it and sets
  // the flag from its result. A drill that exists but is never wired in would
  // leave the condition a blocker forever, so the wiring is asserted here.
  const {readFileSync} = await import('node:fs');
  const gate = readFileSync(new URL('../src/release-acceptance.mjs', import.meta.url), 'utf8');
  assert.match(gate, /import \{runManagedRestoreDrill\} from '\.\/hosted-managed-restore-drill\.mjs'/);
  assert.match(gate, /runManagedRestoreDrill\(\{\}\)/);
  assert.match(gate, /a-managed-provider-restored-the-hosted-database-to-a-chosen-moment/);
  assert.match(gate, /managedPointInTimeRestoreVerified=true/);
  assert.match(gate, /NO_PROVIDER_CREDENTIALS/);
  const readiness = readFileSync(new URL('../src/readiness.mjs', import.meta.url), 'utf8');
  assert.match(readiness, /flag: 'managedPointInTimeRestoreVerified'/);
  // The drill carries the boundary it does not cross, like every other drill.
  const source = readFileSync(new URL('../src/hosted-managed-restore-drill.mjs', import.meta.url), 'utf8');
  assert.match(source, /What this does not close/);
  const doc = readFileSync(new URL('../docs/managed-restore.md', import.meta.url), 'utf8');
  assert.match(doc, /What this does not close/);
});
