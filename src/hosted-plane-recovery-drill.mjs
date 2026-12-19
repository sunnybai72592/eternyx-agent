// The hosted plane recovery drill: the whole of a mission is backed up, the
// backup is restored, the restored copy is compared with the source row by
// row, and the published rollback is rehearsed on a schema the drill owns.
//
// The Agent's state is spread over six planes. A backup of one plane is a
// backup of a part of the Agent, so this drill:
//
//   * puts **one mission** into the rehearsal database across all six planes
//     — the thread, the execution, the memory, the money, the lifecycle and
//     the supervision of the work — so that the state to be restored is real
//     state and not an empty schema;
//   * for every plane, captures the live catalogue, restores the plane into a
//     **second schema** on the same database, and then compares the two
//     sides table by table: the same rows, the same bytes, and the same
//     references between the tables. A copy of the rows without the
//     references is a set of loose values, and it does not count as a restore;
//   * rehearses the **published rollback** on a probe schema the drill owns:
//     the published migration creates the plane, the published rollback
//     removes it with its rows, and applying the published migration again
//     brings the plane back empty. The files that will actually be run are
//     the files that are rehearsed;
//   * and cleans up only its own rows and its own schemas, verifies that it
//     did, and computes its verdict *after* the cleanup.
//
// The credential never reaches a command line, an environment variable or a
// printed line: it lives in the connection's memory for the life of the
// connection.
//
// What this does not close: a restored plane whose parity is exact is not yet
// a plane the runtime can be pointed at — the runtime's stores name their
// own schema in their own code, so a restored copy under another name cannot
// be operated on by that same code until the runtime is told where to look.
// A rollback removes the data inside the schema: it is undone only by
// re-applying the migration, and then only with what a fresh backup holds.
// This drill does not schedule a backup, does not keep a backup, does not
// measure how long a restore takes on a large database, and does not prove
// that the *effects* the mission produced still exist somewhere — only that
// the state that is in the database can be put back.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root, resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';
import { finalizeDrillReport, runVerifiedCleanup } from './hosted-drill-cleanup.mjs';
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
} from './muse/hosted-plane-recovery.mjs';

// The published migration that creates each plane. The drill applies the
// published file when the plane is not there, and never a file of its own.
const PLANE_MIGRATIONS = Object.freeze({
  mission: '20260106000600_agent_mission.sql',
  execution: '20260106000800_agent_execution.sql',
  memory: '20260106000900_agent_memory.sql',
  ledger: '20260106001000_agent_ledger.sql',
  lifecycle: '20260106001100_agent_lifecycle.sql',
  supervision: '20260106001200_agent_supervision.sql'
});

// The plane the rollback is rehearsed on, and the published artifacts of it.
const ROLLBACK_PLANE = 'supervision';

const HASH = 'a'.repeat(64);

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

async function schemaExists(client, schema) {
  const found = await client.query(planSchemaExistsQuery(schema), []);
  return Number(found?.rows?.[0]?.count ?? 0) > 0;
}

async function tableNames(client, schema) {
  const found = await client.query(planTableListQuery(schema), []);
  return (found?.rows ?? []).map(row => row.name);
}

async function foreignKeys(client, schema) {
  const found = await client.query(planForeignKeyQuery(schema), []);
  return found?.rows ?? [];
}

async function countRows(client, schema, table) {
  const found = await client.query('select count(*)::int as count from ' + schema + '.' + table, []);
  return Number(found?.rows?.[0]?.count ?? 0);
}

export async function runHostedPlaneRecoveryDrill({
  databaseUrl,
  target = 'rehearsal',
  suffix = String(Date.now()),
  applicationName = 'eternyx-agent-plane-recovery-drill'
} = {}) {
  const { database, identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  if (!transport.encrypted) throw Error('TLS_REQUIRED');

  const stamp = String(suffix).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 16);
  const actor = 'plane-recovery-' + stamp;
  const tenant = 'plane-recovery-' + stamp;
  const accountId = 'account-' + stamp;
  const missionId = 'mission-' + stamp;
  const threadId = 'thread-' + stamp;
  const workItemId = 'work-' + stamp;
  const now = Date.now();

  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    planes: {},
    seeded: {},
    restore: { state: 'not-attempted', planes: 0, tables: 0, rows: 0, identical: 0, mismatches: [] },
    rollback: { state: 'not-attempted', probe: null, published: null },
    cleanup: 'not-attempted',
    cleanupVerified: false,
    cleanupDetail: null,
    workCompleted: false,
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: a restored plane whose parity is exact is not yet a plane the runtime can be ' +
      'pointed at — the runtime\'s stores name their own schema in their own code, so a restored copy under ' +
      'another name cannot be operated on by that same code until the runtime is told where to look. A rollback ' +
      'removes the data inside the schema: it is undone only by re-applying the migration, and then only with ' +
      'what a fresh backup holds. This drill does not schedule a backup, does not keep a backup, does not ' +
      'measure how long a restore takes on a large database, and does not prove that the effects the mission ' +
      'produced still exist somewhere — only that the state that is in the database can be put back.'
  };

  let client = null;
  const createdSchemas = [];
  const restoreSchemas = [];
  let cleanup = { status: 'failed', verified: false, reasons: ['CLEANUP_NOT_REACHED'], detail: null };

  // The rows of one mission, in every plane. The values are the drill's own,
  // and they are removed again at the end.
  const seed = [
    { table: 'eternyx_agent_mission.missions', columns: ['actor', 'tenant', 'mission_id', 'thread_id', 'title', 'objective', 'status', 'created_at_ms', 'updated_at_ms'], values: [actor, tenant, missionId, threadId, 'Plane recovery', 'Prove that a whole mission can be put back', 'running', now, now] },
    { table: 'eternyx_agent_mission.turns', columns: ['actor', 'tenant', 'mission_id', 'thread_id', 'seq', 'role', 'kind', 'body', 'hash', 'prev_hash', 'at_ms'], values: [actor, tenant, missionId, threadId, 1, 'user', 'goal', 'Put the whole mission back', HASH, '', now] },
    { table: 'eternyx_agent_mission.charges', columns: ['actor', 'tenant', 'mission_id', 'charge_key', 'tool', 'micro', 'at_ms'], values: [actor, tenant, missionId, 'charge-' + stamp, 'tool', 1000, now] },
    { table: 'eternyx_agent_mission.audit_entries', columns: ['actor', 'tenant', 'mission_id', 'seq', 'event', 'idem_key', 'data', 'hash', 'prev_hash', 'at_ms'], values: [actor, tenant, missionId, 1, 'mission_started', 'idem-' + stamp, '{}', HASH, '', now] },
    { table: 'eternyx_agent_execution.executions', columns: ['actor', 'tenant', 'mission_id', 'account_id', 'plan_hash', 'plan', 'state', 'created_at_ms', 'updated_at_ms'], values: [actor, tenant, missionId, accountId, HASH, '{"steps":[]}', 'approved', now, now] },
    { table: 'eternyx_agent_execution.approvals', columns: ['actor', 'tenant', 'mission_id', 'approval_id', 'claimed_by', 'claimed_at_ms'], values: [actor, tenant, missionId, 'approval-' + stamp, 'worker-plane-recovery', now] },
    { table: 'eternyx_agent_execution.claims', columns: ['actor', 'tenant', 'mission_id', 'fence', 'owner', 'claimed_at_ms', 'expires_at_ms'], values: [actor, tenant, missionId, 1, 'worker-plane-recovery', now, now + 60000] },
    { table: 'eternyx_agent_execution.actions', columns: ['actor', 'tenant', 'mission_id', 'action_key', 'receipt', 'at_ms'], values: [actor, tenant, missionId, 'action-' + stamp, '{"ok":true}', now] },
    { table: 'eternyx_agent_memory.profiles', columns: ['actor', 'tenant', 'account_id', 'key', 'value', 'source', 'updated_at_ms'], values: [actor, tenant, accountId, 'plan', 'restore', 'drill', now] },
    { table: 'eternyx_agent_memory.episodes', columns: ['actor', 'tenant', 'account_id', 'seq', 'episode_id', 'thread_id', 'objective', 'outcome', 'status', 'tools', 'digest', 'body', 'hash', 'prev_hash', 'at_ms'], values: [actor, tenant, accountId, 1, 'episode-' + stamp, threadId, 'Restore the mission', 'done', 'done', '[]', 'digest-' + stamp, 'body', HASH, '', now] },
    { table: 'eternyx_agent_ledger.missions', columns: ['actor', 'tenant', 'account_id', 'mission_id', 'ceiling_micro', 'reserved_micro', 'settled_micro', 'state', 'created_at_ms', 'updated_at_ms'], values: [actor, tenant, accountId, missionId, 10000, 1000, 0, 'open', now, now] },
    { table: 'eternyx_agent_ledger.charges', columns: ['actor', 'tenant', 'account_id', 'mission_id', 'amount_micro', 'kind', 'at_ms'], values: [actor, tenant, accountId, missionId, 1000, 'reserved', now] },
    { table: 'eternyx_agent_lifecycle.claims', columns: ['actor', 'tenant', 'account_id', 'mission_id', 'worker', 'fence_token', 'expires_at_ms', 'updated_at_ms'], values: [actor, tenant, accountId, missionId, 'worker-plane-recovery', 1, now + 60000, now] },
    { table: 'eternyx_agent_lifecycle.transitions', columns: ['actor', 'tenant', 'account_id', 'mission_id', 'seq', 'from_status', 'to_status', 'worker', 'fence_token', 'at_ms'], values: [actor, tenant, accountId, missionId, 1, 'open', 'running', 'worker-plane-recovery', 1, now] },
    { table: 'eternyx_agent_supervision.work_items', columns: ['actor', 'tenant', 'account_id', 'work_item_id', 'kind', 'state', 'next_attempt_at_ms', 'created_at_ms', 'updated_at_ms'], values: [actor, tenant, accountId, workItemId, 'plane-recovery', 'pending', now, now, now] },
    { table: 'eternyx_agent_supervision.attempts', columns: ['actor', 'tenant', 'account_id', 'work_item_id', 'attempt_no', 'worker', 'fence_token', 'phase', 'started_at_ms'], values: [actor, tenant, accountId, workItemId, 1, 'worker-plane-recovery', 1, 'claimed', now] },
    { table: 'eternyx_agent_supervision.supervisor_events', columns: ['actor', 'tenant', 'account_id', 'work_item_id', 'event', 'at_ms'], values: [actor, tenant, accountId, workItemId, 'enqueued', now] }
  ];

  // The children before the parents, so that the cleanup never trips a
  // reference on the way out.
  const cleanupTables = [
    'eternyx_agent_supervision.supervisor_events',
    'eternyx_agent_supervision.attempts',
    'eternyx_agent_supervision.work_items',
    'eternyx_agent_lifecycle.transitions',
    'eternyx_agent_lifecycle.claims',
    'eternyx_agent_ledger.charges',
    'eternyx_agent_ledger.missions',
    'eternyx_agent_memory.episodes',
    'eternyx_agent_memory.profiles',
    'eternyx_agent_execution.actions',
    'eternyx_agent_execution.claims',
    'eternyx_agent_execution.approvals',
    'eternyx_agent_execution.executions',
    'eternyx_agent_mission.audit_entries',
    'eternyx_agent_mission.charges',
    'eternyx_agent_mission.turns',
    'eternyx_agent_mission.missions'
  ];

  try {
    client = await connectPostgres({ url: databaseUrl, ca: transport.sslrootcert, applicationName });

    // 1 — every plane is there. A plane that is not there is created from its
    // published migration, and it is dropped again at the end.
    for (const plane of AGENT_PLANES) {
      const present = await schemaExists(client, plane.schema);
      report.planes[plane.id] = { schema: plane.schema, present, applied: false };
      if (!present) {
        const file = PLANE_MIGRATIONS[plane.id];
        const sql = readFileSync(join(root, 'supabase', 'migrations', file), 'utf8');
        await client.execute(sql);
        report.planes[plane.id].applied = true;
        createdSchemas.push(plane.schema);
      }
    }

    // 2 — one mission, in every plane.
    for (const row of seed) {
      const placeholders = row.columns.map((_, index) => '$' + (index + 1)).join(', ');
      await client.query(
        'insert into ' + row.table + ' (' + row.columns.join(', ') + ') values (' + placeholders + ')',
        row.values
      );
      report.seeded[row.table] = 1;
    }
    for (const row of seed) {
      const [schema, table] = row.table.split('.');
      const count = await countRows(client, schema, table);
      if (count < 1) throw Error('THE_SEEDED_ROW_IS_MISSING_' + row.table);
    }

    // 3 — the restore, plane by plane.
    for (const plane of AGENT_PLANES) {
      const target = restoreSchemaFor(stamp, plane.id);
      const tables = await tableNames(client, plane.schema);
      if (!tables.length) throw Error('THE_PLANE_HAS_NO_TABLES_' + plane.id);
      const keys = await foreignKeys(client, plane.schema);
      const statements = planRestoreStatements({
        source: plane.schema,
        target,
        tables,
        foreignKeys: keys
      });
      await client.execute('drop schema if exists ' + target + ' cascade;');
      for (const statement of statements) await client.execute(statement);
      restoreSchemas.push(target);

      const comparisons = [];
      let rows = 0;
      let identical = 0;
      for (const table of tables) {
        const source = await client.query(planParityStatement({ schema: plane.schema, table }), []);
        const restored = await client.query(planParityStatement({ schema: target, table }), []);
        const parity = readParity(source?.rows?.[0], restored?.rows?.[0]);
        rows += parity.rows;
        if (parity.identical) identical += 1;
        comparisons.push({ table, ...parity });
      }
      const restoredKeys = await foreignKeys(client, target);
      const planeReport = {
        schema: plane.schema,
        restoreSchema: target,
        tables: tables.length,
        rows,
        identicalTables: identical,
        foreignKeys: keys.length,
        restoredForeignKeys: restoredKeys.length,
        comparisons
      };
      report.planes[plane.id] = { ...report.planes[plane.id], ...planeReport };
      if (identical !== tables.length) {
        report.restore.mismatches.push(plane.id);
      }
      if (restoredKeys.length !== keys.length) {
        report.restore.mismatches.push(plane.id + ':foreign-keys');
      }
    }
    report.restore = {
      state: report.restore.mismatches.length ? 'mismatched' : 'restored',
      planes: AGENT_PLANES.length,
      tables: Object.values(report.planes).reduce((total, plane) => total + (plane.tables ?? 0), 0),
      rows: Object.values(report.planes).reduce((total, plane) => total + (plane.rows ?? 0), 0),
      identical: Object.values(report.planes).reduce((total, plane) => total + (plane.identicalTables ?? 0), 0),
      mismatches: report.restore.mismatches
    };
    if (report.restore.mismatches.length) throw Error('THE_RESTORE_DID_NOT_MATCH_' + report.restore.mismatches.join('_'));

    // 4 — the published rollback, rehearsed on a schema the drill owns.
    {
      const plane = AGENT_PLANES.find(entry => entry.id === ROLLBACK_PLANE);
      const probe = probeSchemaFor(stamp);
      const migrationFile = PLANE_MIGRATIONS[ROLLBACK_PLANE];
      const rollbackFile = migrationFile.replace(/\.sql$/, '.down.sql');
      const probePlan = planRollbackProbe({
        migrationSql: readFileSync(join(root, 'supabase', 'migrations', migrationFile), 'utf8'),
        rollbackSql: readFileSync(join(root, 'supabase', 'rollback', rollbackFile), 'utf8'),
        source: plane.schema,
        probe
      });
      await client.execute('drop schema if exists ' + probe + ' cascade;');

      // The published migration creates the probe plane.
      await client.execute(probePlan.migration);
      if (!await schemaExists(client, probe)) throw Error('THE_PROBE_SCHEMA_WAS_NOT_CREATED');
      const probeTable = probe + '.work_items';
      await client.query(
        'insert into ' + probeTable + ' (actor, tenant, account_id, work_item_id, kind, state, next_attempt_at_ms, created_at_ms, updated_at_ms) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [actor, tenant, accountId, workItemId, 'probe', 'pending', now, now, now]
      );
      const seededRows = await countRows(client, probe, 'work_items');
      if (seededRows !== 1) throw Error('THE_PROBE_ROW_IS_MISSING');

      // The published rollback removes the probe plane, with its row.
      await client.execute(probePlan.rollback);
      const gone = await schemaExists(client, probe);
      if (gone) throw Error('THE_ROLLBACK_LEFT_THE_SCHEMA');

      // And the published migration brings it back, empty.
      await client.execute(probePlan.migration);
      const back = await schemaExists(client, probe);
      if (!back) throw Error('THE_MIGRATION_DID_NOT_BRING_THE_SCHEMA_BACK');
      const afterRows = await countRows(client, probe, 'work_items');
      if (afterRows !== 0) throw Error('THE_REAPPLIED_SCHEMA_WAS_NOT_EMPTY');

      report.rollback = {
        state: 'rehearsed',
        probe,
        published: {
          migration: 'supabase/migrations/' + migrationFile,
          rollback: 'supabase/rollback/' + rollbackFile
        },
        seededRows,
        rowsAfterReapply: afterRows
      };
    }

    report.workCompleted = true;
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    const deletes = cleanupTables.map(table => ({
      label: table,
      sql: 'delete from ' + table + ' where actor=$1 and tenant=$2',
      parameters: [actor, tenant]
    }));
    const verifications = cleanupTables.map(table => ({
      label: table,
      sql: 'select count(*)::int as count from ' + table + ' where actor=$1 and tenant=$2',
      parameters: [actor, tenant]
    }));
    cleanup = await runVerifiedCleanup(client, {
      deletes,
      verifications,
      drops: [...restoreSchemas, ...createdSchemas]
    });
    report.cleanupDetail = cleanup.detail;
    try { if (client) await client.close(); } catch { /* the drill is over */ }
  }

  // The verdict is calculated after the cleanup has run, so a cleanup that
  // failed can never be reported as a pass.
  finalizeDrillReport(report, cleanup);
  return report;
}
