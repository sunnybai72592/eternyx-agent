// The offline half of the host-database partition drill.
//
// The drill cuts a real link to a real database and is never exercised here,
// because a test that cannot reach the database cannot claim a link was cut.
// What is checked here is the part that can be checked without a network: the
// proxied URL points at the proxy's address and keeps the real credentials and
// database, so the only difference from a direct connection is the path, and
// the drill refuses a connection it cannot address.

import assert from 'node:assert/strict';
import test from 'node:test';
import { runHostDbPartitionDrill } from '../src/host-db-partition-drill.mjs';

test('the drill refuses a connection it cannot address', async () => {
  await assert.rejects(
    () => runHostDbPartitionDrill({ databaseUrl: 'not-a-connection' }),
    /INVALID_CONNECTION_URL/
  );
});

test('the drill refuses the platform stand-in on the canonical host', async () => {
  await assert.rejects(
    () => runHostDbPartitionDrill({
      databaseUrl: 'postgresql://u:p@db.devnstkszrtftfvcunwo.supabase.co:5432/postgres',
      target: 'rehearsal'
    }),
    /REHEARSAL_STANDIN_REFUSED_ON_CANONICAL_HOST/
  );
});

test('the proxied URL points at the proxy and keeps the real credentials and database', async () => {
  const { proxiedUrl } = await import('../src/host-db-partition-drill.mjs');
  const url = 'postgresql://user%40x:secret@db.example.test:5432/mydb';
  const proxied = proxiedUrl(url, '127.0.0.1', 6543);
  const parsed = new URL(proxied);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.port, '6543');
  assert.equal(parsed.pathname, '/mydb');
  assert.equal(decodeURIComponent(parsed.username), 'user@x');
  assert.equal(parsed.password, 'secret');
});
