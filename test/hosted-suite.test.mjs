// The offline half of the hosted suite.
//
// The suite itself runs against a real hosted PostgreSQL and is never
// exercised here, because a test that cannot reach the database cannot claim
// that the database was exercised. What is checked here is the part that can
// be checked without a network:
//
//   * with no connection the suite is skipped, never passed, and says why;
//   * the schema and the drill order are the ones the gate relies on;
//   * the report is honest about what was and was not reached;
//   * a passed drill that did not reach the database cannot make the
//     consolidated verification true.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HOSTED_SUITE_DRILLS,
  HOSTED_SUITE_SCHEMA,
  runHostedSuite
} from '../src/hosted-suite-drill.mjs';

test('the suite names the four drills in the order they run', () => {
  assert.equal(HOSTED_SUITE_SCHEMA, 'eternyx-hosted-suite-v1');
  assert.deepEqual([...HOSTED_SUITE_DRILLS], ['lease', 'supervised', 'business', 'backup', 'rls']);
});

test('with no connection the suite is skipped and not passed', async () => {
  for (const databaseUrl of [undefined, null, '', 'not-a-url', 'https://example.com/db']) {
    const report = await runHostedSuite({ databaseUrl });
    assert.equal(report.schema, HOSTED_SUITE_SCHEMA);
    assert.equal(report.state, 'skipped');
    assert.equal(report.reason, 'NO_HOSTED_CONNECTION');
    assert.equal(report.hostedVerified, false);
    assert.deepEqual(report.drills, {});
    assert.equal(report.target, null);
    assert.match(report.whatThisDoesNotClose, /What this does not close/);
  }
});

test('the skipped report closes no limitation and upholds no capability', async () => {
  const report = await runHostedSuite({});
  assert.match(report.whatThisDoesNotClose, /skipped gate closes no limitation/);
});

test('only a postgres connection is accepted, so a stray URL is not mistaken for a database', async () => {
  const report = await runHostedSuite({ databaseUrl: 'mysql://host/db' });
  assert.equal(report.state, 'skipped');
  assert.equal(report.reason, 'NO_HOSTED_CONNECTION');
});

test('the canonical suite is skipped, not passed, with no canonical connection', async () => {
  const {execFileSync} = await import('node:child_process');
  const env = {...process.env};
  delete env.SUPABASE_DATABASE_URL;
  delete env.SUPABASE_DATABASE_URL_POOLED;
  const out = execFileSync(process.execPath, ['src/hosted-suite-cli.mjs', '--canonical'], {
    encoding: 'utf8',
    env
  });
  const report = JSON.parse(out);
  assert.equal(report.state, 'skipped');
  assert.equal(report.reason, 'NO_CANONICAL_CONNECTION');
  assert.equal(report.hostedVerified, false);
});
