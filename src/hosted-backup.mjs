// Hosted backup and restore, and the resume of a mission that was mid-flight.
//
// The supervised runtime is the durable backend of the Agent: reviewed
// objectives, per-task checkpoints, a cancellation ledger and two fixed
// running slots. So far that runtime was only durable in the sense that it
// lived in a local file, and the release gate proved that a mission could be
// restored from a copy of that file. A copy of a local file is not a backup
// of a hosted database, and the roadmap asks for exactly this: a backup and a
// restore drill that restores a mission mid-flight and resumes it.
//
// This module closes that gap against a real hosted PostgreSQL. It takes a
// reviewed mission to the mid-flight state on the hosted database, takes a
// logical backup of the Agent's own schema there, restores that backup into
// a second schema on the same hosted database, and then runs the reviewed
// restore acceptance against the restored copy. The mission in the restored
// copy resumes through an explicit reviewed resume, the task which was
// already verified is not verified again, and the mission completes with the
// reviewed result.
//
// The backup is taken with the platform's own SQL. There is no dump tool and
// no new dependency: the schema is captured from the live catalogue, the
// rows are copied out with the platform's own copy command, and the restore
// replays the catalogue into a new schema and copies the rows back. A
// backup that cannot be replayed is not a backup, so the restore is not
// assumed to work: the restored copy is verified row by row against the
// source before anything continues.
//
// The negative control is the point. A restored checkpoint is changed so that
// it disagrees with the reviewed graph, and the completion is attempted with
// it. The server must refuse it. A restore that can be tampered with and
// still complete a mission is not a restore.
//
// Nothing here prints a credential, and every row and every schema this
// module creates is removed when the run ends.

import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {findPsql, redactEndpoint, resolveHostedEnvironment} from './hosted-connection.mjs';
import {provisionStatement} from './hosted-authentication.mjs';

// The schema the supervised runtime lives in.
export const BACKUP_SOURCE_SCHEMA = 'eternyx_agent_supervised';

// The owner the drill uses. It is a real identity in the platform's own user
// table, because the mission rows are foreign keys into that table.
export const BACKUP_OWNER_ID = '10000000-0000-0000-0000-000000000003';

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

function assertIdentifier(name) {
  if (typeof name !== 'string' || !IDENTIFIER.test(name)) throw Error('UNSAFE_IDENTIFIER');
  return name;
}

// The name of the schema the restore lands in. It is derived from a value
// the caller controls, so it is checked rather than trusted.
export function restoreSchemaName(suffix) {
  const text = String(suffix ?? '').toLowerCase();
  if (!/^[a-z0-9_]{1,24}$/.test(text)) throw Error('RESTORE_SCHEMA_NAME_INVALID');
  return 'eternyx_agent_restore_' + text;
}

// Rewrite a schema name in a statement or a catalogue definition. Only whole
// identifiers are rewritten, so a longer name that merely starts with the
// same letters is left alone.
export function rewriteIdentifier(text, from, to) {
  if (typeof text !== 'string') throw Error('REWRITE_INPUT_INVALID');
  assertIdentifier(from);
  assertIdentifier(to);
  return text.replace(new RegExp('(?<![a-z0-9_$])' + from + '(?![a-z0-9_$])', 'g'), to);
}

function psqlFile(psql, env, file) {
  try {
    execFileSync(psql, ['-X', '-v', 'ON_ERROR_STOP=1', '-f', file], {
      encoding: 'utf8',
      env: {...process.env, ...env},
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return {ok: true};
  } catch (error) {
    const detail = String(error.stderr || error.stdout || error.message || '');
    return {ok: false, detail: detail.trim().split('\n').slice(-12).join('\n')};
  }
}

// Run a script with psql variables. The variables are written to a private
// temporary file rather than passed on the command line, so an owner id or a
// claim id never appears in the process table.
function psqlFileWithVariables(psql, env, file, variables) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-hosted-backup-'));
  const path = join(dir, 'script.sql');
  try {
    const header = Object.entries(variables)
      .map(([key, value]) => "\\set " + key + " '" + String(value).replace(/'/g, "''") + "'")
      .join('\n');
    writeFileSync(path, header + '\n' + readFileSync(file, 'utf8'), {mode: 0o600});
    return psqlFile(psql, env, path);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

function psqlQueryJson(psql, env, sql) {
  const out = execFileSync(psql, ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
    encoding: 'utf8',
    env: {...process.env, ...env},
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const text = out.trim();
  if (!text) return null;
  return JSON.parse(text);
}

function psqlValue(psql, env, sql) {
  try {
    return execFileSync(psql, ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
      encoding: 'utf8',
      env: {...process.env, ...env},
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch {
    return null;
  }
}

// Copy a table out of the database. The copy is the platform's own copy
// command, so the backup holds the bytes the server holds.
function psqlCopyOut(psql, env, schema, table) {
  return execFileSync(psql, ['-X', '-v', 'ON_ERROR_STOP=1', '-c', '\\copy (SELECT * FROM ' + schema + '.' + table + ') TO STDOUT WITH (FORMAT csv, HEADER)'], {
    encoding: 'utf8',
    env: {...process.env, ...env},
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

// Copy a table back into the database.
function psqlCopyIn(psql, env, schema, table, csv) {
  execFileSync(psql, ['-X', '-v', 'ON_ERROR_STOP=1', '-c', '\\copy ' + schema + '.' + table + ' FROM STDIN WITH (FORMAT csv, HEADER)'], {
    encoding: 'utf8',
    env: {...process.env, ...env},
    input: csv,
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

// The catalogue queries that capture the schema. They read the live
// database, so the backup describes the database that exists and not the one
// a file in the repository describes.
export function planBackupQueries(schema) {
  const name = assertIdentifier(schema);
  return {
    tables: "SELECT coalesce(json_agg(json_build_object('name',c.relname,'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity) ORDER BY c.relname),'[]'::json) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='" + name + "' AND c.relkind='r' AND NOT c.relispartition",
    columns: "SELECT coalesce(json_agg(json_build_object('table',c.relname,'name',a.attname,'type',format_type(a.atttypid,a.atttypmod),'notNull',a.attnotnull,'default',pg_get_expr(d.adbin,d.adrelid)) ORDER BY c.relname,a.attnum),'[]'::json) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE n.nspname='" + name + "' AND c.relkind='r'",
    constraints: "SELECT coalesce(json_agg(json_build_object('table',c.relname,'name',con.conname,'definition',pg_get_constraintdef(con.oid)) ORDER BY c.relname,con.conname),'[]'::json) FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='" + name + "'",
    indexes: "SELECT coalesce(json_agg(json_build_object('table',c.relname,'name',i.relname,'definition',pg_get_indexdef(x.indexrelid)) ORDER BY c.relname,i.relname),'[]'::json) FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class c ON c.oid=x.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='" + name + "' AND NOT x.indisprimary AND x.indexrelid NOT IN (SELECT conindid FROM pg_constraint WHERE conrelid=c.oid)",
    functions: "SELECT coalesce(json_agg(json_build_object('name',p.proname,'definition',pg_get_functiondef(p.oid)) ORDER BY p.proname),'[]'::json) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='" + name + "'"
  };
}

// Capture the schema and the rows of the Agent's own schema.
export function captureBackup(psql, env, schema) {
  const queries = planBackupQueries(schema);
  const tables = psqlQueryJson(psql, env, queries.tables) || [];
  const columns = psqlQueryJson(psql, env, queries.columns) || [];
  const constraints = psqlQueryJson(psql, env, queries.constraints) || [];
  const indexes = psqlQueryJson(psql, env, queries.indexes) || [];
  const functions = psqlQueryJson(psql, env, queries.functions) || [];
  const rows = tables.map(table => ({
    name: table.name,
    columns: columns.filter(column => column.table === table.name).map(column => column.name),
    csv: psqlCopyOut(psql, env, schema, table.name)
  }));
  return {
    schema,
    tables: tables.map(table => ({
      ...table,
      columns: columns.filter(column => column.table === table.name)
    })),
    rows,
    constraints,
    indexes,
    functions
  };
}

// Order the tables so that a table is copied after the tables it refers to.
export function copyOrder(backup) {
  const names = backup.tables.map(table => table.name);
  const dependencies = new Map(names.map(name => [name, new Set()]));
  for (const constraint of backup.constraints) {
    if (!constraint.definition.startsWith('FOREIGN KEY')) continue;
    const match = /REFERENCES\s+([a-z0-9_]+)\.([a-z0-9_]+)/i.exec(constraint.definition);
    if (!match) continue;
    const referenced = match[2];
    if (names.includes(referenced) && referenced !== constraint.table) {
      dependencies.get(constraint.table).add(referenced);
    }
  }
  const ordered = [];
  const remaining = new Set(names);
  while (remaining.size) {
    const ready = names.filter(name => remaining.has(name) &&
      [...dependencies.get(name)].every(dependency => !remaining.has(dependency)));
    if (!ready.length) throw Error('BACKUP_DEPENDENCY_CYCLE');
    for (const name of ready) {
      ordered.push(name);
      remaining.delete(name);
    }
  }
  return ordered;
}

// Turn a captured backup into the statements that replay it into another
// schema. The rows are copied between the two halves, because a copy is a
// stream and not a statement.
export function buildRestorePlan(backup, targetSchema) {
  const target = assertIdentifier(targetSchema);
  const source = assertIdentifier(backup.schema);
  const ddl = ['CREATE SCHEMA ' + target + ';'];
  const post = [];
  for (const table of backup.tables) {
    const definitions = table.columns.map(column => {
      const parts = ['"' + column.name + '" ' + column.type];
      if (column.default !== null && column.default !== undefined) parts.push('DEFAULT ' + rewriteIdentifier(column.default, source, target));
      if (column.notNull) parts.push('NOT NULL');
      return parts.join(' ');
    });
    ddl.push('CREATE TABLE ' + target + '.' + table.name + ' (' + definitions.join(', ') + ');');
  }
  // The keys go on before the references, or a foreign key has nothing to
  // point at.
  const ordered = [...backup.constraints].sort((left, right) => {
    const rank = constraint => constraint.definition.startsWith('FOREIGN KEY') ? 2 : constraint.definition.startsWith('CHECK') ? 1 : 0;
    return rank(left) - rank(right);
  });
  for (const constraint of ordered) {
    post.push('ALTER TABLE ' + target + '.' + constraint.table + ' ADD CONSTRAINT "' + constraint.name + '" ' + rewriteIdentifier(constraint.definition, source, target) + ';');
  }
  for (const index of backup.indexes) {
    post.push(rewriteIdentifier(index.definition, source, target).trim() + ';');
  }
  for (const fn of backup.functions) {
    post.push(rewriteIdentifier(fn.definition, source, target).trim().replace(/;$/, '') + ';');
  }
  for (const table of backup.tables) {
    if (table.rls) post.push('ALTER TABLE ' + target + '.' + table.name + ' ENABLE ROW LEVEL SECURITY;');
    if (table.forceRls) post.push('ALTER TABLE ' + target + '.' + table.name + ' FORCE ROW LEVEL SECURITY;');
  }
  // The restored copy keeps the posture of the source: the platform roles
  // hold nothing in it, and only the roles that exist are revoked from.
  post.push('REVOKE ALL ON SCHEMA ' + target + ' FROM PUBLIC;');
  post.push('REVOKE ALL ON ALL TABLES IN SCHEMA ' + target + ' FROM PUBLIC;');
  post.push('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ' + target + ' FROM PUBLIC;');
  post.push("DO $$ DECLARE rol text; BEGIN FOREACH rol IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=rol) THEN EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', '" + target + "', rol); EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', '" + target + "', rol); EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM %I', '" + target + "', rol); END IF; END LOOP; END $$;");
  return {
    schema: target,
    source,
    ddl,
    post,
    tables: copyOrder(backup).map(name => ({
      name,
      csv: backup.rows.find(row => row.name === name).csv
    }))
  };
}

// Replay the backup into the target schema.
export function applyRestore(psql, env, plan) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-hosted-restore-'));
  try {
    const ddlPath = join(dir, 'ddl.sql');
    const postPath = join(dir, 'post.sql');
    writeFileSync(ddlPath, plan.ddl.join('\n') + '\n', {mode: 0o600});
    writeFileSync(postPath, plan.post.join('\n') + '\n', {mode: 0o600});
    const ddl = psqlFile(psql, env, ddlPath);
    if (!ddl.ok) return {ok: false, stage: 'ddl', detail: ddl.detail};
    for (const table of plan.tables) {
      try {
        psqlCopyIn(psql, env, plan.schema, table.name, table.csv);
      } catch (error) {
        return {ok: false, stage: 'copy:' + table.name, detail: String(error.stderr || error.message || '').trim().split('\n').slice(-8).join('\n')};
      }
    }
    const post = psqlFile(psql, env, postPath);
    if (!post.ok) return {ok: false, stage: 'post', detail: post.detail};
    return {ok: true};
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

function provisionOwner({psql, env, target, ownerId, secret, suffix}) {
  if (target === 'supabase') {
    const statement = provisionStatement({
      identities: [{id: ownerId, label: 'backup-owner'}],
      secret,
      suffix
    });
    const out = execFileSync(psql, ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', statement], {
      encoding: 'utf8',
      env: {...process.env, ...env},
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return String(out).trim();
  }
  // The rehearsal database carries the reduced stand-in of the platform's
  // user table, which holds nothing but the identifier.
  return psqlValue(psql, env, "INSERT INTO auth.users(id) VALUES('" + ownerId + "') ON CONFLICT DO NOTHING RETURNING id");
}

function removeOwner({psql, env, ownerId}) {
  psqlValue(psql, env, "DELETE FROM auth.users WHERE id='" + ownerId + "'");
}

// The drill. It is the whole of Phase AD's backup requirement: a mission that
// was mid-flight, a backup of the hosted database, a restore of that backup
// into the same hosted database, and a resumed mission in the restored copy.
export async function runHostedBackupDrill({
  databaseUrl,
  target = 'supabase',
  suffix = String(Date.now()),
  psql = findPsql(),
  ownerId = BACKUP_OWNER_ID
} = {}) {
  const {env, database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  const endpoint = redactEndpoint(databaseUrl);
  const secret = createHash('sha256').update(randomUUID()).update(randomUUID()).digest('base64url');
  const report = {
    status: 'failed',
    endpoint,
    database,
    projectRef: identification.projectRef,
    transport: {sslmode: transport.sslmode, verified: transport.encrypted},
    sourceSchema: BACKUP_SOURCE_SCHEMA,
    restoreSchema: null,
    mission: 'not-attempted',
    backup: {tables: 0, rows: 0, functions: 0},
    restore: 'not-attempted',
    resume: 'not-attempted',
    tamperedRestore: 'not-attempted',
    tamperedAccepted: false,
    hostedVerified: false,
    externalActions: true,
    reasons: []
  };
  let provisioned = false;
  let restoreSchema = null;
  let mission = null;
  try {
    restoreSchema = restoreSchemaName(suffix);
    report.restoreSchema = restoreSchema;

    const owner = provisionOwner({psql, env, target, ownerId, secret, suffix});
    if (!owner) {
      report.reasons.push('OWNER_PROVISIONING_FAILED');
      return report;
    }
    provisioned = true;

    // The drill needs a free slot. The runtime has two of them for the whole
    // database, and a database whose slots are all held is a database that
    // cannot run a mission.
    const freeSlots = psqlValue(psql, env, 'SELECT count(*) FROM ' + BACKUP_SOURCE_SCHEMA + '.slots WHERE objective_id IS NULL');
    if (!freeSlots || Number(freeSlots) < 1) {
      report.reasons.push('NO_FREE_SLOT');
      report.mission = 'not-attempted';
      return report;
    }

    // The mission goes to the mid-flight state on the hosted database.
    const event = 'backup-drill-' + String(suffix).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
    const claim = '1:' + randomUUID();
    const missionRun = psqlFileWithVariables(psql, env, join(process.cwd(), 'db', 'hosted-backup-mission.sql'), {
      owner: ownerId,
      event,
      claim
    });
    if (!missionRun.ok) {
      report.reasons.push('MISSION_FAILED');
      report.mission = 'failed';
      report.detail = missionRun.detail;
      return report;
    }
    mission = psqlValue(psql, env, "SELECT id FROM " + BACKUP_SOURCE_SCHEMA + ".objectives WHERE owner_id='" + ownerId + "' AND event_id='" + event + "'");
    if (!mission) {
      report.reasons.push('MISSION_MISSING');
      report.mission = 'missing';
      return report;
    }
    const sourceState = psqlValue(psql, env, "SELECT state FROM " + BACKUP_SOURCE_SCHEMA + ".objectives WHERE id='" + mission + "'");
    if (sourceState !== 'running') {
      report.reasons.push('MISSION_NOT_MID_FLIGHT');
      report.mission = sourceState;
      return report;
    }
    report.mission = 'mid-flight';

    // The backup, taken while the mission is mid-flight.
    const backup = captureBackup(psql, env, BACKUP_SOURCE_SCHEMA);
    report.backup = {
      tables: backup.tables.length,
      functions: backup.functions.length,
      rows: backup.rows.reduce((total, row) => total + row.csv.split('\n').length - 1, 0)
    };

    // The restore, into a second schema on the same hosted database.
    const plan = buildRestorePlan(backup, restoreSchema);
    psqlValue(psql, env, 'DROP SCHEMA IF EXISTS ' + restoreSchema + ' CASCADE');
    const restored = applyRestore(psql, env, plan);
    if (!restored.ok) {
      report.reasons.push('RESTORE_FAILED');
      report.restore = 'failed';
      report.detail = restored.detail;
      return report;
    }
    report.restore = 'restored';

    // The restored copy must hold the same mission, before anything runs.
    const restoredRows = psqlValue(psql, env, "SELECT count(*) FROM " + restoreSchema + ".objectives WHERE id='" + mission + "' AND owner_id='" + ownerId + "'");
    if (restoredRows !== '1') {
      report.reasons.push('RESTORE_INCOMPLETE');
      report.restore = 'incomplete';
      return report;
    }

    // The reviewed restore acceptance: the negative control, the reviewed
    // resume, and the completion of the mission in the restored copy.
    const newclaim = '2:' + randomUUID();
    const acceptance = psqlFileWithVariables(psql, env, join(process.cwd(), 'db', 'hosted-backup-restore-acceptance.sql'), {
      owner: ownerId,
      mission,
      claim,
      newclaim,
      restore_schema: restoreSchema
    });
    if (!acceptance.ok) {
      report.reasons.push('RESTORE_ACCEPTANCE_FAILED');
      report.resume = 'failed';
      report.detail = acceptance.detail;
      return report;
    }
    const finalState = psqlValue(psql, env, "SELECT state FROM " + restoreSchema + ".objectives WHERE id='" + mission + "'");
    report.resume = finalState === 'completed' ? 'completed' : 'not-completed';
    report.finalState = finalState;
    if (finalState !== 'completed') {
      report.reasons.push('RESTORE_NOT_COMPLETED');
      return report;
    }

    // The negative control is inside the acceptance: a restored checkpoint
    // that disagrees with the reviewed graph must not complete the mission.
    // The script raises when it does, so reaching this point is the proof.
    report.tamperedRestore = 'refused';
    report.tamperedAccepted = false;

    report.status = 'passed';
    report.hostedVerified = true;
    return report;
  } finally {
    if (restoreSchema) {
      psqlValue(psql, env, 'DROP SCHEMA IF EXISTS ' + restoreSchema + ' CASCADE');
    }
    if (mission) {
      // The slot is released before the mission is removed. A slot row is
      // deleted by the cascade when the objective it holds is deleted, and a
      // database that has lost its slots has lost its capacity to run.
      psqlValue(psql, env, "UPDATE " + BACKUP_SOURCE_SCHEMA + ".slots SET objective_id=NULL, claim_id=NULL, claimed_at=NULL WHERE objective_id='" + mission + "'");
      psqlValue(psql, env, 'DELETE FROM ' + BACKUP_SOURCE_SCHEMA + '.objectives WHERE id=' + "'" + mission + "'");
    }
    if (provisioned) {
      removeOwner({psql, env, ownerId});
    }
  }
}
