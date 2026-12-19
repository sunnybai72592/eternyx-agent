// The plane recovery module: what a restore has to prove, and what a rollback
// has to prove.
//
// The Agent's hosted state is spread over six planes: the mission thread, the
// execution state, the personal memory, the cost ledger, the mission
// lifecycle and the supervision of the work. A backup that covers one plane
// is a backup of a part of the Agent, and a restore that cannot be shown to
// carry the *whole* state of a mission is not a restore: it is a copy.
//
// So this module states the two things that have to be true, as statements
// that can be read and reviewed before they are run:
//
//   * a **restore** is proved by parity: every table of the source plane must
//     be present in the restored plane, with the same number of rows and the
//     same bytes, and the references between the tables must be there too —
//     a copy of the rows without the references is a table of loose values;
//   * a **rollback** is proved by the published artifacts themselves: the
//     published migration must create the plane, and the published rollback
//     must remove it, and applying the migration again must bring the plane
//     back empty. A rollback file that has never been run is a sentence, not
//     a rollback.
//
// Everything here is a pure function of its arguments: it builds SQL and it
// reads SQL. Nothing here opens a connection, so the rules can be tested
// without a database and the statements that reach the database are the
// statements that were reviewed.
//
// What this does not close: a restore that matches the source byte for byte
// is not proof that the *runtime* can be pointed at the restored copy — the
// runtime's stores name their schema in their own code, so a restored plane
// under another name cannot be operated on by that same code until the
// runtime is told where to look. And a rollback that removes a schema removes
// the data inside it: it is reversible only by re-applying the migration, and
// then only with the data that a fresh backup holds. This module does not
// make a backup, does not schedule one, and does not restore anything by
// itself.

import { rewriteIdentifier } from '../hosted-backup.mjs';

// The six planes of the Agent that hold the state of a mission. The list is
// explicit on purpose: a plane that is added later and not added here is a
// plane that is not covered by a restore.
export const AGENT_PLANES = Object.freeze([
  Object.freeze({ id: 'mission', schema: 'eternyx_agent_mission' }),
  Object.freeze({ id: 'execution', schema: 'eternyx_agent_execution' }),
  Object.freeze({ id: 'memory', schema: 'eternyx_agent_memory' }),
  Object.freeze({ id: 'ledger', schema: 'eternyx_agent_ledger' }),
  Object.freeze({ id: 'lifecycle', schema: 'eternyx_agent_lifecycle' }),
  Object.freeze({ id: 'supervision', schema: 'eternyx_agent_supervision' })
]);

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

function assertIdentifier(name) {
  if (typeof name !== 'string' || !IDENTIFIER.test(name)) throw Error('UNSAFE_IDENTIFIER');
  return name;
}

// The name of the restored copy of a plane. It is derived from a value the
// caller controls and it is checked, never trusted.
export function restoreSchemaFor(suffix, planeId) {
  const text = String(suffix ?? '').toLowerCase();
  if (!/^[a-z0-9_]{1,16}$/.test(text)) throw Error('RESTORE_SCHEMA_NAME_INVALID');
  if (!/^[a-z0-9_]{1,16}$/.test(String(planeId ?? ''))) throw Error('RESTORE_SCHEMA_NAME_INVALID');
  const name = 'eternyx_agent_restore_' + text + '_' + planeId;
  if (name.length > 63) throw Error('RESTORE_SCHEMA_NAME_INVALID');
  return assertIdentifier(name);
}

// The name of the probe schema the rollback is rehearsed in. The probe schema
// is the drill's own: it is never the schema that holds real work.
export function probeSchemaFor(suffix) {
  const text = String(suffix ?? '').toLowerCase();
  if (!/^[a-z0-9_]{1,16}$/.test(text)) throw Error('PROBE_SCHEMA_NAME_INVALID');
  return assertIdentifier('eternyx_agent_probe_' + text);
}

// The catalogue query that lists the tables of a plane.
export function planTableListQuery(schema) {
  const name = assertIdentifier(schema);
  return "select c.relname as name from pg_class c join pg_namespace n on n.oid=c.relnamespace " +
    "where n.nspname='" + name + "' and c.relkind='r' and not c.relispartition order by c.relname";
}

// The catalogue query that lists the foreign keys of a plane. A restore
// without them is a set of tables, not a plane.
export function planForeignKeyQuery(schema) {
  const name = assertIdentifier(schema);
  return "select con.conname as name, con.conrelid::regclass::text as source_table, " +
    "pg_get_constraintdef(con.oid) as definition from pg_constraint con " +
    "join pg_class c on c.oid=con.conrelid join pg_namespace n on n.oid=c.relnamespace " +
    "where n.nspname='" + name + "' and con.contype='f' order by con.conname";
}

// The statements that create the restored copy of a plane and copy the rows
// into it. The tables are created with the shape of the source, the rows are
// copied in the order the references allow, and the references are added
// afterwards — a reference added before the rows are there is a reference to
// nothing.
export function planRestoreStatements({ source, target, tables, foreignKeys = [] }) {
  const from = assertIdentifier(source);
  const to = assertIdentifier(target);
  if (!Array.isArray(tables) || !tables.length) throw Error('RESTORE_PLAN_HAS_NO_TABLES');
  const statements = ['CREATE SCHEMA ' + to + ';'];
  for (const table of tables) {
    const name = assertIdentifier(table);
    statements.push('CREATE TABLE ' + to + '.' + name + ' (LIKE ' + from + '.' + name + ' INCLUDING ALL);');
  }
  for (const table of tables) {
    const name = assertIdentifier(table);
    statements.push('INSERT INTO ' + to + '.' + name + ' SELECT * FROM ' + from + '.' + name + ';');
  }
  for (const key of foreignKeys) {
    const table = assertIdentifier(String(key.source_table ?? '').split('.').pop());
    const definition = rewriteIdentifier(key.definition, from, to);
    statements.push('ALTER TABLE ' + to + '.' + table + ' ADD CONSTRAINT "' + key.name + '" ' + definition + ';');
  }
  return statements;
}

// The statement that proves one table of a plane is the same in the source
// and in the restored copy. The digest is over the rows themselves, in a
// fixed order, so a row that was changed, lost or gained is a different
// digest and not a row count that happens to match.
export function planParityStatement({ schema, table }) {
  const name = assertIdentifier(schema);
  const relation = assertIdentifier(table);
  return "select count(*)::int as rows, " +
    "md5(coalesce(string_agg(t::text, E'\\n' order by t::text), '')) as digest " +
    "from " + name + '.' + relation + ' t';
}

// Read one parity row and say whether the two sides agree.
export function readParity(source, restored) {
  const sourceRows = Number(source?.rows ?? 0);
  const restoredRows = Number(restored?.rows ?? 0);
  const sameDigest = typeof source?.digest === 'string' && source.digest === restored?.digest;
  return {
    rows: sourceRows,
    restoredRows,
    digest: source?.digest ?? null,
    restoredDigest: restored?.digest ?? null,
    identical: sourceRows === restoredRows && sameDigest
  };
}

// The rollback rehearsal. The published migration and the published rollback
// are both rewritten so that they act on a probe schema the drill owns, and
// nothing else. The published files are not edited and not re-authored: what
// is rehearsed is the file that will actually be run.
export function planRollbackProbe({ migrationSql, rollbackSql, source, probe }) {
  const from = assertIdentifier(source);
  const to = assertIdentifier(probe);
  if (typeof migrationSql !== 'string' || !migrationSql.trim()) throw Error('PROBE_MIGRATION_MISSING');
  if (typeof rollbackSql !== 'string' || !rollbackSql.trim()) throw Error('PROBE_ROLLBACK_MISSING');
  const migration = rewriteIdentifier(migrationSql, from, to);
  const rollback = rewriteIdentifier(rollbackSql, from, to);
  if (migration.includes(from)) throw Error('PROBE_MIGRATION_STILL_NAMES_THE_SOURCE');
  if (rollback.includes(from)) throw Error('PROBE_ROLLBACK_STILL_NAMES_THE_SOURCE');
  return { probe: to, source: from, migration, rollback };
}

// The statement that says whether a schema is there.
export function planSchemaExistsQuery(schema) {
  const name = assertIdentifier(schema);
  return "select count(*)::int as count from pg_namespace where nspname='" + name + "'";
}
