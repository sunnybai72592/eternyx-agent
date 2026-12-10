// The offline half of the hosted backup and restore drill.
//
// The drill itself runs against a real hosted PostgreSQL and is never
// exercised here, because a test that cannot reach the database cannot
// claim that the database was exercised. What is checked here is the part
// that can be checked without a network: the shape of the plan, the refusals
// it makes, and the fact that the reviewed acceptance still contains the
// negative control it is supposed to contain.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {root} from '../src/hosted-connection.mjs';
import {
  BACKUP_SOURCE_SCHEMA,
  buildRestorePlan,
  copyOrder,
  planBackupQueries,
  restoreSchemaName,
  rewriteIdentifier
} from '../src/hosted-backup.mjs';

const acceptance = readFileSync(join(root, 'db', 'hosted-backup-restore-acceptance.sql'), 'utf8');
const mission = readFileSync(join(root, 'db', 'hosted-backup-mission.sql'), 'utf8');

const backup = {
  schema: BACKUP_SOURCE_SCHEMA,
  tables: [
    {
      name: 'objectives',
      rls: true,
      forceRls: true,
      columns: [
        {table: 'objectives', name: 'id', type: 'uuid', notNull: true, default: 'gen_random_uuid()'},
        {table: 'objectives', name: 'owner_id', type: 'uuid', notNull: true, default: null},
        {table: 'objectives', name: 'state', type: 'text', notNull: true, default: "'awaiting_review'::text"}
      ]
    },
    {
      name: 'task_checkpoints',
      rls: true,
      forceRls: true,
      columns: [
        {table: 'task_checkpoints', name: 'objective_id', type: 'uuid', notNull: true, default: null},
        {table: 'task_checkpoints', name: 'task_id', type: 'text', notNull: true, default: null}
      ]
    }
  ],
  rows: [
    {name: 'objectives', columns: ['id', 'owner_id', 'state'], csv: 'id,owner_id,state\n'},
    {name: 'task_checkpoints', columns: ['objective_id', 'task_id'], csv: 'objective_id,task_id\n'}
  ],
  constraints: [
    {table: 'task_checkpoints', name: 'task_checkpoints_pkey', definition: 'PRIMARY KEY (objective_id, task_id)'},
    {table: 'objectives', name: 'objectives_pkey', definition: 'PRIMARY KEY (id)'},
    {table: 'task_checkpoints', name: 'task_checkpoints_objective_id_fkey', definition: 'FOREIGN KEY (objective_id) REFERENCES eternyx_agent_supervised.objectives(id) ON DELETE CASCADE'}
  ],
  indexes: [
    {table: 'objectives', name: 'objectives_owner_state', definition: 'CREATE INDEX objectives_owner_state ON eternyx_agent_supervised.objectives USING btree (owner_id, state)'}
  ],
  functions: [
    {name: 'digest', definition: 'CREATE OR REPLACE FUNCTION eternyx_agent_supervised.digest(p_value jsonb)\n RETURNS text\n LANGUAGE sql\n AS $function$ SELECT 1 $function$'}
  ]
};

test('the restore schema name is derived, not trusted', () => {
  assert.equal(restoreSchemaName('abc123'), 'eternyx_agent_restore_abc123');
  assert.throws(() => restoreSchemaName('drop schema public cascade'), /RESTORE_SCHEMA_NAME_INVALID/);
  assert.throws(() => restoreSchemaName(''), /RESTORE_SCHEMA_NAME_INVALID/);
  assert.throws(() => restoreSchemaName('a-b'), /RESTORE_SCHEMA_NAME_INVALID/);
});

test('only whole identifiers are rewritten', () => {
  const rewritten = rewriteIdentifier(
    'SELECT eternyx_agent_supervised.digest(x) FROM eternyx_agent_supervised_extra.y',
    'eternyx_agent_supervised',
    'eternyx_agent_restore_1'
  );
  assert.match(rewritten, /eternyx_agent_restore_1\.digest/);
  assert.match(rewritten, /eternyx_agent_supervised_extra\.y/);
  assert.throws(() => rewriteIdentifier('x', 'not an identifier', 'y'), /UNSAFE_IDENTIFIER/);
  assert.throws(() => rewriteIdentifier('x', 'a', 'B-'), /UNSAFE_IDENTIFIER/);
});

test('the backup plan reads the live catalogue and not a file', () => {
  const queries = planBackupQueries(BACKUP_SOURCE_SCHEMA);
  for (const sql of Object.values(queries)) {
    assert.match(sql, /pg_catalog|pg_class|pg_proc|pg_index|pg_constraint/);
    assert.match(sql, /eternyx_agent_supervised/);
  }
  assert.throws(() => planBackupQueries('eternyx_agent_supervised; drop schema public'), /UNSAFE_IDENTIFIER/);
});

test('a table is copied after the tables it refers to', () => {
  assert.deepEqual(copyOrder(backup), ['objectives', 'task_checkpoints']);
  const cyclic = {
    ...backup,
    constraints: [
      {table: 'a', name: 'a_fkey', definition: 'FOREIGN KEY (x) REFERENCES eternyx_agent_supervised.b(id)'},
      {table: 'b', name: 'b_fkey', definition: 'FOREIGN KEY (x) REFERENCES eternyx_agent_supervised.a(id)'}
    ],
    tables: [{name: 'a', rls: false, forceRls: false, columns: []}, {name: 'b', rls: false, forceRls: false, columns: []}],
    rows: []
  };
  assert.throws(() => copyOrder(cyclic), /BACKUP_DEPENDENCY_CYCLE/);
});

test('the restore plan replays the schema into another schema', () => {
  const plan = buildRestorePlan(backup, 'eternyx_agent_restore_1');
  const ddl = plan.ddl.join('\n');
  const post = plan.post.join('\n');
  assert.match(ddl, /CREATE SCHEMA eternyx_agent_restore_1;/);
  assert.match(ddl, /CREATE TABLE eternyx_agent_restore_1\.objectives/);
  assert.match(ddl, /"id" uuid DEFAULT gen_random_uuid\(\) NOT NULL/);
  // The keys go on before the references.
  assert.ok(post.indexOf('objectives_pkey') < post.indexOf('task_checkpoints_objective_id_fkey'));
  // The reference points at the restored table and not at the source.
  assert.match(post, /REFERENCES eternyx_agent_restore_1\.objectives\(id\)/);
  assert.doesNotMatch(post, /REFERENCES eternyx_agent_supervised\./);
  // The functions come back too, because a restore without the runtime's own
  // API cannot resume a mission.
  assert.match(post, /CREATE OR REPLACE FUNCTION eternyx_agent_restore_1\.digest/);
  // The posture of the source is kept.
  assert.match(post, /ENABLE ROW LEVEL SECURITY/);
  assert.match(post, /FORCE ROW LEVEL SECURITY/);
  assert.match(post, /REVOKE ALL ON SCHEMA eternyx_agent_restore_1 FROM PUBLIC/);
  // No credential, and no source schema left in a definition that should
  // have been rewritten.
  assert.doesNotMatch(ddl + post, /PGPASSWORD|postgres:\/\/|password=/);
  assert.equal(plan.tables.length, 2);
  assert.equal(plan.tables[0].name, 'objectives');
});

test('the restore plan refuses a target that is not an identifier', () => {
  assert.throws(() => buildRestorePlan(backup, 'eternyx_agent_restore_1; drop schema public'), /UNSAFE_IDENTIFIER/);
});

test('the acceptance keeps its negative control', () => {
  assert.match(acceptance, /a tampered restore completed a mission/);
  assert.match(acceptance, /jsonb_set\(source_receipt/);
  assert.match(acceptance, /WHEN others THEN/);
  assert.match(acceptance, /refused := true/);
  // The mission is resumed explicitly and never silently.
  assert.match(acceptance, /resume_review/);
  assert.match(acceptance, /the first checkpoint was rewritten by the resume/);
});

test('the acceptance reads its values from the session and not from a literal', () => {
  const block = acceptance.slice(acceptance.indexOf('DO $$'), acceptance.indexOf('$$;', acceptance.indexOf('DO $$')));
  assert.doesNotMatch(block, /:'/);
  assert.match(block, /current_setting\('eternyx\.owner'\)/);
  assert.match(block, /current_setting\('eternyx\.restore_schema'\)/);
});

test('the mission script leaves the mission mid-flight', () => {
  assert.match(mission, /record_checkpoint/);
  assert.match(mission, /create_review/);
  assert.match(mission, /approve_review/);
  assert.match(mission, /claim_next/);
  assert.doesNotMatch(mission, /settle\(/);
});
