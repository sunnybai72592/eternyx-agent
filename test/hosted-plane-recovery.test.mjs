// The offline half of the plane recovery work.
//
// The drill itself runs against a real hosted PostgreSQL and is never
// exercised here, because a test that cannot reach the database cannot claim
// that the database was exercised. What is checked here is the part that can
// be checked without a network: the rules that decide what a restore has to
// prove and what a rollback has to prove, the published artifacts the
// rollback rehearsal acts on, and the honesty of the drill's own report.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {root} from '../src/hosted-connection.mjs';
import {
  AGENT_PLANES,
  planForeignKeyQuery,
  planParityStatement,
  planRestoreStatements,
  planRollbackProbe,
  planSchemaExistsQuery,
  planTableListQuery,
  probeSchemaFor,
  readParity,
  restoreSchemaFor
} from '../src/muse/hosted-plane-recovery.mjs';

const publishedMigration = readFileSync(
  join(root, 'supabase', 'migrations', '20260106001200_agent_supervision.sql'),
  'utf8'
);
const publishedRollback = readFileSync(
  join(root, 'supabase', 'rollback', '20260106001200_agent_supervision.down.sql'),
  'utf8'
);

test('the six planes of the Agent are named', () => {
  assert.deepEqual(AGENT_PLANES.map(plane => plane.schema), [
    'eternyx_agent_mission',
    'eternyx_agent_execution',
    'eternyx_agent_memory',
    'eternyx_agent_ledger',
    'eternyx_agent_lifecycle',
    'eternyx_agent_supervision'
  ]);
});

test('the restored copy of a plane has a derived name', () => {
  assert.equal(restoreSchemaFor('abc123', 'memory'), 'eternyx_agent_restore_abc123_memory');
  assert.throws(() => restoreSchemaFor('drop schema public cascade', 'memory'), /RESTORE_SCHEMA_NAME_INVALID/);
  assert.throws(() => restoreSchemaFor('', 'memory'), /RESTORE_SCHEMA_NAME_INVALID/);
  assert.throws(() => restoreSchemaFor('abc', 'memory; drop schema public'), /RESTORE_SCHEMA_NAME_INVALID/);
});

test('the rollback rehearsal acts on a probe schema the drill owns', () => {
  assert.equal(probeSchemaFor('abc123'), 'eternyx_agent_probe_abc123');
  assert.throws(() => probeSchemaFor('a-b'), /PROBE_SCHEMA_NAME_INVALID/);
});

test('the catalogue is read and not assumed', () => {
  const tables = planTableListQuery('eternyx_agent_memory');
  assert.match(tables, /pg_class/);
  assert.match(tables, /eternyx_agent_memory/);
  const keys = planForeignKeyQuery('eternyx_agent_memory');
  assert.match(keys, /pg_get_constraintdef/);
  assert.match(keys, /contype='f'/);
  assert.match(planSchemaExistsQuery('eternyx_agent_memory'), /pg_namespace/);
  assert.throws(() => planTableListQuery('eternyx_agent_memory; drop schema public'), /UNSAFE_IDENTIFIER/);
});

test('a restore copies the shape, the rows and the references', () => {
  const statements = planRestoreStatements({
    source: 'eternyx_agent_mission',
    target: 'eternyx_agent_restore_1_mission',
    tables: ['missions', 'turns'],
    foreignKeys: [{
      name: 'turns_mission_fkey',
      source_table: 'eternyx_agent_mission.turns',
      definition: 'FOREIGN KEY (actor, tenant, mission_id) REFERENCES eternyx_agent_mission.missions(actor, tenant, mission_id) ON DELETE CASCADE'
    }]
  });
  assert.equal(statements[0], 'CREATE SCHEMA eternyx_agent_restore_1_mission;');
  // The tables exist before the rows are copied into them.
  assert.ok(statements.indexOf('CREATE TABLE eternyx_agent_restore_1_mission.missions (LIKE eternyx_agent_mission.missions INCLUDING ALL);')
    < statements.indexOf('INSERT INTO eternyx_agent_restore_1_mission.missions SELECT * FROM eternyx_agent_mission.missions;'));
  // The references are added after the rows are there.
  const add = statements.findIndex(statement => statement.startsWith('ALTER TABLE'));
  const insert = statements.findIndex(statement => statement.startsWith('INSERT INTO'));
  assert.ok(add > insert);
  // The reference points at the restored copy and not at the source.
  assert.match(statements[add], /REFERENCES eternyx_agent_restore_1_mission\.missions/);
  assert.doesNotMatch(statements[add], /REFERENCES eternyx_agent_mission\./);
});

test('a restore of nothing is refused', () => {
  assert.throws(() => planRestoreStatements({
    source: 'eternyx_agent_mission',
    target: 'eternyx_agent_restore_1_mission',
    tables: []
  }), /RESTORE_PLAN_HAS_NO_TABLES/);
  assert.throws(() => planRestoreStatements({
    source: 'eternyx_agent_mission',
    target: 'eternyx_agent_restore_1_mission; drop schema public',
    tables: ['missions']
  }), /UNSAFE_IDENTIFIER/);
});

test('parity is proved over the rows and not over a row count', () => {
  const sql = planParityStatement({schema: 'eternyx_agent_memory', table: 'profiles'});
  assert.match(sql, /count\(\*\)/);
  assert.match(sql, /md5\(/);
  assert.match(sql, /string_agg\(t::text/);
  assert.match(sql, /order by t::text/);
  assert.throws(() => planParityStatement({schema: 'eternyx_agent_memory', table: 'profiles; drop table x'}), /UNSAFE_IDENTIFIER/);
});

test('two sides that disagree are not identical', () => {
  const same = readParity({rows: 3, digest: 'abc'}, {rows: 3, digest: 'abc'});
  assert.equal(same.identical, true);
  const fewer = readParity({rows: 3, digest: 'abc'}, {rows: 2, digest: 'abc'});
  assert.equal(fewer.identical, false);
  const changed = readParity({rows: 3, digest: 'abc'}, {rows: 3, digest: 'xyz'});
  assert.equal(changed.identical, false);
  const empty = readParity({rows: 0, digest: ''}, {rows: 0, digest: ''});
  assert.equal(empty.identical, true);
  assert.equal(empty.rows, 0);
});

test('the rollback rehearsal uses the published files', () => {
  const probe = planRollbackProbe({
    migrationSql: publishedMigration,
    rollbackSql: publishedRollback,
    source: 'eternyx_agent_supervision',
    probe: 'eternyx_agent_probe_abc123'
  });
  assert.match(probe.migration, /CREATE SCHEMA eternyx_agent_probe_abc123;/);
  assert.match(probe.rollback, /DROP SCHEMA IF EXISTS eternyx_agent_probe_abc123 CASCADE;/);
  assert.doesNotMatch(probe.migration, /eternyx_agent_supervision/);
  assert.doesNotMatch(probe.rollback, /eternyx_agent_supervision/);
  // The published files themselves are not edited by the rehearsal.
  assert.match(publishedMigration, /CREATE SCHEMA eternyx_agent_supervision;/);
  assert.match(publishedRollback, /DROP SCHEMA IF EXISTS eternyx_agent_supervision CASCADE;/);
});

test('a rehearsal without its artifacts is refused', () => {
  assert.throws(() => planRollbackProbe({
    migrationSql: '',
    rollbackSql: publishedRollback,
    source: 'eternyx_agent_supervision',
    probe: 'eternyx_agent_probe_abc123'
  }), /PROBE_MIGRATION_MISSING/);
  assert.throws(() => planRollbackProbe({
    migrationSql: publishedMigration,
    rollbackSql: '   ',
    source: 'eternyx_agent_supervision',
    probe: 'eternyx_agent_probe_abc123'
  }), /PROBE_ROLLBACK_MISSING/);
});

test('the drill and its page say what they do not close', () => {
  const drill = readFileSync(join(root, 'src', 'hosted-plane-recovery-drill.mjs'), 'utf8');
  assert.match(drill, /What this does not close/);
  const doc = readFileSync(join(root, 'docs', 'hosted-plane-recovery.md'), 'utf8');
  assert.match(doc, /What this does not close/);
});
