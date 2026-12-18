// The effective-privilege audit.
//
// Every Agent schema says in its own candidate file that no API role may
// reach it. Saying it is not the same as proving it: a managed database
// hands privileges out by default — `anon`, `authenticated` and
// `service_role` inherit `SELECT` on a new view and the default privileges of
// the role that created it — and a schema that was migrated before the
// revocations were added still holds what the platform gave it.
//
// This module reads the catalogue and asks the server the question that
// matters: may this role, *effectively*, do this to this object? The
// `has_*_privilege` functions answer for a role with its memberships and its
// inherited grants, so a privilege that arrives through `PUBLIC` or through
// another role is counted, not hidden.
//
// The audit enumerates every relation, every sequence and every routine in
// every Agent schema, and it asks about all of them. An audit that checks
// one representative table is a spot check, and a spot check is what let the
// leak through in the first place.
//
// What this does not close: it reads the database's own catalogue, so it
// proves what the database would enforce and not what the HTTP surface in
// front of it exposes — the API isolation drill proves the runtime refusal,
// and neither of them proves that the platform's own edge will not add a
// route. It reads the privileges as they are now, so a migration applied
// after the audit is not covered by it; that is why the audit is a gate leg
// and not a one-time check. It does not cover the roles a deployment may add
// later, and it does not cover a platform that grants privileges through a
// role the audit does not know about — the enumeration is of the roles the
// platform names.

export const AGENT_SCHEMA_PREFIX = 'eternyx_agent_';
export const API_ROLES = Object.freeze(['anon', 'authenticated', 'service_role']);
export const PUBLIC_ROLE = 'public';
export const TABLE_PRIVILEGES = Object.freeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']);
export const SEQUENCE_PRIVILEGES = Object.freeze(['USAGE', 'SELECT', 'UPDATE']);
export const FUNCTION_PRIVILEGES = Object.freeze(['EXECUTE']);

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

// The Agent schemas that exist in this database.
export async function agentSchemas(client) {
  const found = await client.query(
    "select nspname from pg_namespace where nspname like 'eternyx\\_agent\\_%' order by nspname"
  );
  return found.rows.map(row => row.nspname);
}

// Every object the Agent owns in a schema: relations, sequences and routines.
export async function agentObjects(client, schema) {
  const relations = await client.query(
    "select c.relname as name, c.relkind as kind from pg_class c join pg_namespace n on n.oid = c.relnamespace" +
    " where n.nspname = $1 and c.relkind in ('r','v','m','f','p') order by c.relname",
    [schema]
  );
  const sequences = await client.query(
    "select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace" +
    " where n.nspname = $1 and c.relkind = 'S' order by c.relname",
    [schema]
  );
  const routines = await client.query(
    "select p.proname as name, p.oid::text as oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace" +
    " where n.nspname = $1 order by p.proname",
    [schema]
  );
  return {
    relations: relations.rows.map(row => ({ name: row.name, kind: row.kind })),
    sequences: sequences.rows.map(row => ({ name: row.name })),
    routines: routines.rows.map(row => ({ name: row.name, oid: row.oid }))
  };
}

const roleArray = roles => '{' + roles.join(',') + '}';

// Audit the effective privileges of every role against every object.
//
// The answer is a report, not a boolean: a violation names the schema, the
// object, the role and the privilege, because a fix needs to know which of
// the four it is.
export async function auditEffectivePrivileges(client, { roles = API_ROLES, schemas = null } = {}) {
  const present = schemas || await agentSchemas(client);
  const audited = [...roles, PUBLIC_ROLE];
  const report = {
    schemas: present,
    roles: audited,
    checked: { relations: 0, sequences: 0, routines: 0, schemaUsage: 0, privileges: 0 },
    violations: [],
    positiveControl: { role: null, relationsReadable: 0, relationsExpected: 0, ok: false },
    status: 'passed',
    reasons: []
  };
  if (present.length === 0) {
    report.status = 'failed';
    report.reasons.push('NO_AGENT_SCHEMAS');
    return report;
  }
  const schemaList = roleArray(present);

  // 1. Schema usage.
  const usage = await client.query(
    "select n.nspname as schema, r as role from pg_namespace n, unnest($1::text[]) as r" +
    " where n.nspname = any($2::text[]) and has_schema_privilege(r, n.nspname, 'USAGE')",
    [roleArray(audited), schemaList]
  );
  report.checked.schemaUsage = usage.rows.length;
  for (const row of usage.rows) {
    report.violations.push({ schema: row.schema, object: row.schema, role: row.role, privilege: 'USAGE', kind: 'schema' });
  }

  // 2. Relations — every table, view, materialised view and foreign table.
  const relations = await client.query(
    "select n.nspname as schema, c.relname as name, r as role, p as privilege" +
    " from pg_class c join pg_namespace n on n.oid = c.relnamespace," +
    " unnest($1::text[]) as r, unnest($2::text[]) as p" +
    " where n.nspname = any($3::text[]) and c.relkind in ('r','v','m','f','p')" +
    " and has_table_privilege(r, n.nspname || '.' || c.relname, p)",
    [roleArray(audited), roleArray(TABLE_PRIVILEGES), schemaList]
  );
  report.checked.relations = relations.rows.length;
  report.checked.privileges += relations.rows.length;
  for (const row of relations.rows) {
    report.violations.push({
      schema: row.schema,
      object: row.schema + '.' + row.name,
      role: row.role,
      privilege: row.privilege,
      kind: 'relation'
    });
  }

  // 3. Sequences.
  const sequences = await client.query(
    "select n.nspname as schema, c.relname as name, r as role, p as privilege" +
    " from pg_class c join pg_namespace n on n.oid = c.relnamespace," +
    " unnest($1::text[]) as r, unnest($2::text[]) as p" +
    " where n.nspname = any($3::text[]) and c.relkind = 'S'" +
    " and has_sequence_privilege(r, n.nspname || '.' || c.relname, p)",
    [roleArray(audited), roleArray(SEQUENCE_PRIVILEGES), schemaList]
  );
  report.checked.sequences = sequences.rows.length;
  report.checked.privileges += sequences.rows.length;
  for (const row of sequences.rows) {
    report.violations.push({
      schema: row.schema,
      object: row.schema + '.' + row.name,
      role: row.role,
      privilege: row.privilege,
      kind: 'sequence'
    });
  }

  // 4. Routines.
  const routines = await client.query(
    "select n.nspname as schema, p.proname as name, r as role, x as privilege" +
    " from pg_proc p join pg_namespace n on n.oid = p.pronamespace," +
    " unnest($1::text[]) as r, unnest($2::text[]) as x" +
    " where n.nspname = any($3::text[])" +
    " and has_function_privilege(r, p.oid, x)",
    [roleArray(audited), roleArray(FUNCTION_PRIVILEGES), schemaList]
  );
  report.checked.routines = routines.rows.length;
  report.checked.privileges += routines.rows.length;
  for (const row of routines.rows) {
    report.violations.push({
      schema: row.schema,
      object: row.schema + '.' + row.name,
      role: row.role,
      privilege: row.privilege,
      kind: 'routine'
    });
  }

  // The positive control: the role the Agent runs as can read the relations
  // it owns, so a clean audit is not the audit of an empty database.
  const who = await client.query('select current_user as u');
  const agentRole = who.rows[0].u;
  report.positiveControl.role = agentRole;
  let readable = 0;
  let expected = 0;
  for (const schema of present) {
    const objects = await agentObjects(client, schema);
    for (const relation of objects.relations) {
      expected += 1;
      const answer = await client.query(
        'select has_table_privilege($1, $2, $3) as p',
        [agentRole, schema + '.' + relation.name, 'SELECT']
      );
      if (answer.rows[0].p === 't') readable += 1;
    }
  }
  report.positiveControl.relationsReadable = readable;
  report.positiveControl.relationsExpected = expected;
  report.positiveControl.ok = expected > 0 && readable === expected;

  if (report.violations.length > 0) {
    report.status = 'failed';
    report.reasons.push('EFFECTIVE_PRIVILEGES_FOUND');
  }
  if (!report.positiveControl.ok) {
    report.status = 'failed';
    report.reasons.push('POSITIVE_CONTROL_FAILED');
  }
  return report;
}

// The forward hardening, applied to a database whose schemas already exist.
//
// It is the same statement the reviewed candidate carries, read from the
// migration file, so the drill applies exactly what an operator would apply.
export async function applyPrivilegeHardening(client, { migration = 'supabase/migrations/20260106000700_agent_privilege_hardening.sql' } = {}) {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { root } = await import('./hosted-connection.mjs');
  const sql = readFileSync(join(root, migration), 'utf8');
  try {
    await client.execute(sql);
    return { applied: true, migration };
  } catch (error) {
    return { applied: false, migration, error: failure(error) };
  }
}
