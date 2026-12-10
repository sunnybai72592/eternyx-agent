import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  authenticateHostedIdentity,
  HOSTED_FIXTURE_IDENTITIES,
  PLATFORM_STRING_COLUMNS,
  provisionStatement
} from '../src/hosted-authentication.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

const publishableKey = 'sb_publishable_' + 'k'.repeat(40);

function source() {
  return readFileSync(join(root, 'src', 'hosted-authentication.mjs'), 'utf8');
}

function acceptanceScript() {
  return readFileSync(join(root, 'db', 'hosted-authenticated-acceptance.sql'), 'utf8');
}

test('the hosted authentication refuses a missing or malformed publishable key', async () => {
  await assert.rejects(
    () => authenticateHostedIdentity({databaseUrl: 'postgresql://u:p@db.example.test:5432/postgres'}),
    /INVALID_AUTH_CONFIG/
  );
  await assert.rejects(
    () => authenticateHostedIdentity({
      databaseUrl: 'postgresql://u:p@db.example.test:5432/postgres',
      publishableKey: 'not-a-publishable-key'
    }),
    /INVALID_AUTH_CONFIG/
  );
});

test('the hosted authentication refuses a host that is not the canonical project', async () => {
  await assert.rejects(
    () => authenticateHostedIdentity({
      databaseUrl: 'postgresql://u:p@db.example.test:5432/postgres',
      publishableKey
    }),
    /CANONICAL_TARGET_REQUIRED/
  );
});

test('the fixture writes every column the platform scans into a plain string', () => {
  const statement = provisionStatement({
    identities: HOSTED_FIXTURE_IDENTITIES,
    secret: 'pw-' + 'abc',
    suffix: 'fixture'
  });
  assert.equal(HOSTED_FIXTURE_IDENTITIES.length, 2);
  for (const column of PLATFORM_STRING_COLUMNS) {
    assert.ok(statement.includes(column), column + ' is not written');
  }
  // The column list is written once as a list and again as empty strings, so
  // the statement names every column the platform reads and leaves none of
  // them null.
  const values = statement.slice(statement.indexOf('VALUES ') + 'VALUES '.length);
  // The row ends where the metadata starts, so the token columns are the
  // empty strings between the confirmed timestamp and the metadata.
  const firstRow = values.slice(0, values.indexOf(",'{"));
  assert.equal((firstRow.match(/''/g) || []).length, PLATFORM_STRING_COLUMNS.length);
  assert.ok(statement.includes('extensions.crypt('));
  assert.ok(statement.includes('now()'));
});

test('the acceptance script keeps its negative controls', () => {
  const script = acceptanceScript();
  assert.match(script, /unclaimed session saw rows/);
  assert.match(script, /another owner profile was visible/);
  assert.match(script, /profile bound to the wrong owner/);
  assert.match(script, /insufficient_privilege/);
  assert.match(script, /ROLLBACK/);
  assert.match(script, /survived rollback/);
});

test('the acceptance script does not interpolate a variable inside a dollar quoted block', () => {
  const script = acceptanceScript();
  const blocks = script.match(/\$\$[\s\S]*?\$\$/g) || [];
  assert.ok(blocks.length >= 3);
  for (const block of blocks) {
    // A dollar quoted block is not substituted by the client, so a value
    // written inside one would reach the server as the literal text.
    assert.doesNotMatch(block, /:'/, 'a psql variable was written inside a dollar quoted block');
  }
  // The values the blocks need are read back out of the session instead.
  assert.match(script, /current_setting\('eternyx\.owner'\)/);
  assert.match(script, /current_setting\('eternyx\.other'\)/);
});

test('the identities the run creates are removed when the run ends', () => {
  const text = source();
  assert.match(text, /finally \{/);
  assert.match(text, /DELETE FROM auth\.users/);
  assert.ok(text.indexOf('DELETE FROM auth.users') > text.indexOf('finally {'));
});

test('a wrong password is the negative control, never the real one', () => {
  const text = source();
  assert.match(text, /password \+ '-wrong'/);
});
