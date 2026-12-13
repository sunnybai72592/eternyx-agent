// The Agent's schemas are private: no API role can reach them.
//
// The lease and supervised tables are forced-row-level-security with no policy,
// and their functions are SECURITY INVOKER. That is deliberate: the tables are
// reached by the Agent server and never by the public REST surface, so there is
// no policy for a browser session to satisfy because a browser session has no
// way in at all. The row level security is a second wall, not the first.
//
// This drill proves the first wall. For every Agent schema it checks that the
// three platform API roles — `anon`, `authenticated` and `service_role` — have
// no USAGE on the schema, no table privilege and no function-execute privilege,
// and then it proves the refusal at runtime: a session switched to
// `authenticated` is told `permission denied for schema`, with SQLSTATE 42501,
// when it tries to read the schema. The positive control is that the server
// role the Agent runs as can read every schema, so the drill is not vacuous.
//
// The two API-facing tables are proved elsewhere: `eternyx_agent_account.profiles`
// by the canonical authentication acceptance, and `eternyx_agent_tenant.records`
// by the rls drill. This drill is about the tables that are meant to have no
// API path at all.
//
// What this does not close: it proves the posture on the canonical project and
// the rehearsal database, and it reads the catalog and a runtime refusal; it
// does not exercise the platform's PostgREST layer, so it proves the database
// refuses the role and not that the HTTP surface has no route; it does not prove
// that a future migration will not grant an API role access, which is why the
// grant audit is a gate leg and not a one-time check; and the release gate still
// reports `productionReady: false`.

import { resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';

export const API_ISOLATION_SCHEMA = 'eternyx-api-isolation-v1';

// The roles the platform's API runs as. `service_role` bypasses row level
// security, so it is the one that most needs to have no schema access at all.
export const API_ROLES = Object.freeze(['anon', 'authenticated', 'service_role']);

// A representative table in each Agent schema, read at runtime as the API role.
export const API_ISOLATION_PROBES = Object.freeze([
  { schema: 'eternyx_agent_lease', table: 'eternyx_agent_lease.leases' },
  { schema: 'eternyx_agent_supervised', table: 'eternyx_agent_supervised.objectives' },
  { schema: 'eternyx_agent_account', table: 'eternyx_agent_account.profiles' },
  { schema: 'eternyx_agent_tenant', table: 'eternyx_agent_tenant.records' }
]);

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

export async function runHostedApiIsolationDrill({ databaseUrl, target = 'rehearsal' } = {}) {
  const { identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  const endpoint = redactPostgresUrl(databaseUrl);

  const report = {
    schema: API_ISOLATION_SCHEMA,
    status: 'failed',
    target,
    endpoint,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    schemas: [],
    checks: {
      noSchemaUsageForApiRoles: false,
      noTableGrantsForApiRoles: false,
      noFunctionGrantsForApiRoles: false,
      runtimeRefusalProven: false,
      serverRoleReachesSchemas: false
    },
    runtime: [],
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: it proves the database refuses the API roles and not that the HTTP surface ' +
      'has no route; it does not prove a future migration will not grant an API role access, which is why the ' +
      'grant audit is a gate leg and not a one-time check; and the release gate still reports ' +
      '`productionReady: false`.'
  };

  let client = null;
  try {
    client = await connectPostgres({
      url: databaseUrl,
      ca: transport.sslrootcert,
      applicationName: 'eternyx-agent-api-isolation'
    });
    report.externalActions = true;

    // The Agent schemas that exist.
    const schemas = await client.query(
      "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'eternyx\\_agent\\_%' ORDER BY nspname"
    );
    report.schemas = schemas.rows.map(row => row.nspname);
    if (report.schemas.length === 0) {
      report.reasons.push('NO_AGENT_SCHEMAS');
      return report;
    }

    // The wire client binds every parameter as text, so a Postgres array
    // literal is passed as a string and cast on the server.
    const roleArray = '{' + API_ROLES.join(',') + '}';

    // 1. No API role has USAGE on any Agent schema.
    let usageClean = true;
    for (const schema of report.schemas) {
      const usage = await client.query(
        "SELECT has_schema_privilege(r, $1, 'USAGE') AS u FROM unnest($2::text[]) AS r",
        [schema, roleArray]
      );
      if (usage.rows.some(row => row.u === 't')) usageClean = false;
    }
    report.checks.noSchemaUsageForApiRoles = usageClean;

    // 2. No table privilege for an API role on any Agent schema.
    const grants = await client.query(
      "SELECT count(*)::int AS n FROM information_schema.role_table_grants " +
      "WHERE table_schema LIKE 'eternyx\\_agent\\_%' AND grantee = ANY($1::text[])",
      [roleArray]
    );
    report.checks.noTableGrantsForApiRoles = Number(grants.rows[0].n) === 0;

    // 3. No function-execute privilege for an API role on any Agent schema.
    const routine = await client.query(
      "SELECT count(*)::int AS n FROM information_schema.routine_privileges " +
      "WHERE routine_schema LIKE 'eternyx\\_agent\\_%' AND grantee = ANY($1::text[])",
      [roleArray]
    );
    report.checks.noFunctionGrantsForApiRoles = Number(routine.rows[0].n) === 0;

    // 4. Positive control: the server role the Agent runs as can read each
    //    schema, so a clean audit is not the audit of an empty or broken
    //    database.
    let reachable = true;
    for (const probe of API_ISOLATION_PROBES) {
      if (!report.schemas.includes(probe.schema)) continue;
      try {
        await client.query('SELECT count(*)::int AS n FROM ' + probe.table);
      } catch {
        reachable = false;
      }
    }
    report.checks.serverRoleReachesSchemas = reachable;

    // 5. The refusal at runtime: switch to `authenticated` and try to read each
    //    representative table. Each attempt is under its own savepoint so one
    //    refusal does not abort the next.
    let allRefused = true;
    for (const probe of API_ISOLATION_PROBES) {
      if (!report.schemas.includes(probe.schema)) continue;
      await client.execute('BEGIN');
      await client.execute('SET LOCAL ROLE authenticated');
      await client.execute('SAVEPOINT probe');
      let refused = false;
      let code = null;
      try {
        await client.query('SELECT count(*)::int AS n FROM ' + probe.table);
      } catch (error) {
        code = error && error.code ? error.code : null;
        refused = code === '42501' || /permission denied/i.test(failure(error));
      }
      report.runtime.push({ schema: probe.schema, refused, code });
      if (!refused) allRefused = false;
      await client.execute('ROLLBACK');
    }
    report.checks.runtimeRefusalProven = allRefused && report.runtime.length > 0;

    const passed = Object.values(report.checks).every(Boolean);
    if (!passed) {
      report.reasons.push('API_ISOLATION_NOT_PROVEN');
      return report;
    }
    report.status = 'passed';
    report.hostedVerified = true;
    return report;
  } catch (error) {
    report.reasons.push(failure(error));
    return report;
  } finally {
    if (client) {
      try { await client.close(); } catch { /* nothing left to close */ }
    }
  }
}
