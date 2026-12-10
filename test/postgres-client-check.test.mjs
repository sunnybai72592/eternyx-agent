// The offline half of the PostgreSQL client check.
//
// The check itself runs against a real server, and it is never exercised
// here, because a test that cannot reach the server cannot claim that the
// server was reached. What is checked here is the part that can be checked
// without a network: that the check refuses a connection it should refuse,
// and that it asks for exactly the things it claims to ask for.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {root} from '../src/hosted-connection.mjs';
import {runPostgresClientCheck} from '../src/postgres-client-check.mjs';

const check = readFileSync(join(root, 'src', 'postgres-client-check.mjs'), 'utf8');
const client = readFileSync(join(root, 'src', 'postgres-client.mjs'), 'utf8');

test('the check refuses a connection it should refuse', async () => {
  await assert.rejects(
    () => runPostgresClientCheck({databaseUrl: 'not-a-connection'}),
    /INVALID_CONNECTION_URL/
  );
  await assert.rejects(
    () => runPostgresClientCheck({databaseUrl: 'postgresql://u:p@db.example.test:5432/postgres', target: 'supabase'}),
    /CANONICAL_TARGET_REQUIRED/
  );
  await assert.rejects(
    () => runPostgresClientCheck({databaseUrl: 'postgresql://u:p@db.devnstkszrtftfvcunwo.supabase.co:5432/postgres', target: 'rehearsal'}),
    /REHEARSAL_STANDIN_REFUSED_ON_CANONICAL_HOST/
  );
});

test('the check asks for the things it claims to check', () => {
  assert.match(check, /select version\(\)/);
  assert.match(check, /\$1::text as value/);
  assert.match(check, /eternyx_agent_check_missing_table/);
  assert.match(check, /transaction/);
  assert.match(check, /reuseAfterError/);
  // The check reads the SQLSTATE of the error it provoked.
  assert.match(check, /error\.code/);
});

test('the check never prints a credential', () => {
  assert.doesNotMatch(check, /PGPASSWORD/);
  assert.ok(!check.includes('password='));
});

test('the client verifies the server certificate', () => {
  assert.match(client, /rejectUnauthorized: true/);
  assert.match(client, /TLS_REFUSED_BY_SERVER/);
  assert.match(client, /SCRAM_SERVER_SIGNATURE_MISMATCH/);
});
