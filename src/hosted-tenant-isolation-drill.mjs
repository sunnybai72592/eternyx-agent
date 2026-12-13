// Tenant isolation, enforced by row level security, on a real hosted
// PostgreSQL.
//
// Every hosted drill so far connected as the schema owner, and the owner of a
// table bypasses row level security unless the table forces it. On the
// rehearsal database the owner carries `rolbypassrls`, so the owner bypasses
// the policy even where the table forces it. That meant the release gate could
// describe the tenant policy and could not prove it enforced anything.
//
// This drill closes that gap honestly. It provisions two tenants' rows as the
// owner, then switches the session to the platform's own `authenticated` role,
// which does not bypass row level security, and proves the policy binds:
//
//   * a session that claims tenant A sees A's row and not B's;
//   * a write for tenant B while claiming tenant A is refused by the policy's
//     WITH CHECK, not by a missing grant;
//   * an update aimed at tenant B while claiming tenant A touches no row;
//   * a session with no claim sees nothing, so a missing claim is a denial and
//     not a default-allow.
//
// The negative control is the point. The same claim, read as the owner,
// returns both tenants' rows — so the isolation comes from the role switch and
// not from the claim alone. A test that cannot fail is not a test.
//
// Everything runs inside one transaction that is rolled back, so the drill
// leaves no row and no grant behind.
//
// What this does not close: the tenant claim is set here by the operator, not
// derived from a signed token, so this proves the policy enforces a claim and
// not that the claim is trustworthy — deriving it from a verified token is
// proved only by the canonical hosted authentication acceptance, which needs
// the canonical project this sandbox cannot reach. The rehearsal database is a
// real hosted PostgreSQL and not the canonical project, so the policy under
// test is the reviewed candidate in `db/hosted-tenant-candidate.sql` and not
// the deployed project's own policies. The privileges the `authenticated` role
// needs are granted inside the rolled-back transaction, so the reviewed grant
// and the claim derivation are separate steps in production. There is no API
// surface and no browser session here, and the release gate still reports
// `productionReady: false`.

import { resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';

export const TENANT_ISOLATION_SCHEMA = 'eternyx-tenant-isolation-v1';

export const TENANT_SCHEMA = 'eternyx_agent_tenant';
export const TENANT_TABLE = TENANT_SCHEMA + '.records';
export const TENANT_ROLE = 'authenticated';

// Two tenants that never existed before and are rolled back afterwards.
export const TENANT_FIXTURE = Object.freeze({
  a: 'aaaaaaaa-0000-4000-8000-00000000a001',
  b: 'bbbbbbbb-0000-4000-8000-00000000b001',
  rowA: 'aaaaaaaa-0000-4000-8000-00000000a0a1',
  rowB: 'bbbbbbbb-0000-4000-8000-00000000b0b1',
  forged: 'cccccccc-0000-4000-8000-00000000c0c1'
});

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

function trailingCount(command) {
  const match = /\s(\d+)$/.exec(String(command || ''));
  return match ? Number(match[1]) : null;
}

export async function runHostedTenantIsolationDrill({ databaseUrl, target = 'rehearsal' } = {}) {
  const { database, identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  const endpoint = redactPostgresUrl(databaseUrl);

  const report = {
    schema: TENANT_ISOLATION_SCHEMA,
    status: 'failed',
    target,
    endpoint,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    policy: { enabled: false, forced: false, name: null, owner: null },
    role: { name: TENANT_ROLE, bypassrls: null },
    checks: {
      ownTenantVisible: false,
      otherTenantHidden: false,
      forgedWriteRefused: false,
      crossTenantUpdateBlocked: false,
      noClaimDenied: false,
      ownerBypassObserved: false
    },
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: the tenant claim is set by the operator and not derived from a signed token, ' +
      'so this proves the policy enforces a claim and not that the claim is trustworthy; the rehearsal database ' +
      'is a real hosted PostgreSQL and not the canonical project, so the policy under test is the reviewed ' +
      'candidate and not the deployed project\'s own policies; the role\'s privileges are granted inside a ' +
      'rolled-back transaction, so the reviewed grant and the claim derivation are separate steps in production; ' +
      'there is no API surface and no browser session here; and the release gate still reports ' +
      '`productionReady: false`.'
  };

  let client = null;
  try {
    client = await connectPostgres({
      url: databaseUrl,
      ca: transport.sslrootcert,
      applicationName: 'eternyx-agent-tenant-isolation'
    });
    report.externalActions = true;

    // The setup is read, not assumed: the policy must be enabled and forced,
    // the role must not bypass row level security, and the table must exist.
    const state = await client.query(
      'SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, pg_get_userbyid(c.relowner) AS owner ' +
      'FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace ' +
      "WHERE n.nspname='" + TENANT_SCHEMA + "' AND c.relname='records'"
    );
    if (state.rows.length !== 1) {
      report.reasons.push('TENANT_TABLE_MISSING');
      return report;
    }
    report.policy.enabled = state.rows[0].rls === 't';
    report.policy.forced = state.rows[0].forced === 't';
    report.policy.owner = state.rows[0].owner;

    const policy = await client.query(
      'SELECT policyname FROM pg_policies WHERE schemaname=$1 AND tablename=$2',
      [TENANT_SCHEMA, 'records']
    );
    report.policy.name = policy.rows.length === 1 ? policy.rows[0].policyname : null;

    const role = await client.query('SELECT rolbypassrls FROM pg_roles WHERE rolname=$1', [TENANT_ROLE]);
    report.role.bypassrls = role.rows.length === 1 ? role.rows[0].rolbypassrls === 't' : null;

    if (!report.policy.enabled || !report.policy.forced || !report.policy.name) {
      report.reasons.push('TENANT_POLICY_NOT_ENFORCED');
      return report;
    }
    if (report.role.bypassrls !== false) {
      report.reasons.push('TENANT_ROLE_BYPASSES_RLS');
      return report;
    }

    const count = async (where, params) => {
      const result = await client.query('SELECT count(*)::int AS n FROM ' + TENANT_TABLE + (where ? ' WHERE ' + where : ''), params);
      return Number(result.rows[0].n);
    };
    const claim = tenant => client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);

    await client.execute('BEGIN');
    try {
      // The role needs to reach the table at all; row level security then
      // decides which rows it may see and write. The grant disappears with
      // the transaction.
      await client.execute('GRANT USAGE ON SCHEMA ' + TENANT_SCHEMA + ' TO ' + TENANT_ROLE);
      await client.execute('GRANT SELECT, INSERT, UPDATE, DELETE ON ' + TENANT_TABLE + ' TO ' + TENANT_ROLE);

      // Two tenants' rows, written as the owner, which bypasses the policy.
      await client.query(
        'INSERT INTO ' + TENANT_TABLE + '(id, tenant_id, kind, body) VALUES ' +
        '($1,$2,$3,$4),($5,$6,$7,$8)',
        [TENANT_FIXTURE.rowA, TENANT_FIXTURE.a, 'probe', '{"tenant":"a"}',
          TENANT_FIXTURE.rowB, TENANT_FIXTURE.b, 'probe', '{"tenant":"b"}']
      );

      // Negative control: the same claim read as the owner returns both rows,
      // so what follows is isolation by role and not by claim alone.
      await claim(TENANT_FIXTURE.a);
      report.checks.ownerBypassObserved = (await count()) === 2;
      await claim('');

      // Switch to the platform's own role, which does not bypass the policy.
      await client.execute('SET LOCAL ROLE ' + TENANT_ROLE);
      await claim(TENANT_FIXTURE.a);

      // 1. The claiming session sees its own tenant's row.
      report.checks.ownTenantVisible = (await count()) === 1;

      // 2. Another tenant's row is invisible, and is not missing either: the
      //    unfiltered count is one and the targeted count is zero.
      report.checks.otherTenantHidden = (await count('tenant_id=$1', [TENANT_FIXTURE.b])) === 0;

      // 3. An update aimed at another tenant touches no row, because the
      //    policy's USING clause filters it out before the write.
      await client.execute('SAVEPOINT cross_update');
      const updated = await client.query(
        'UPDATE ' + TENANT_TABLE + ' SET body=$1 WHERE tenant_id=$2',
        ['{"tenant":"b-tampered"}', TENANT_FIXTURE.b]
      );
      report.checks.crossTenantUpdateBlocked = trailingCount(updated.command) === 0;
      await client.execute('RELEASE SAVEPOINT cross_update');

      // 4. A write for another tenant while claiming A is refused by the
      //    policy's WITH CHECK, and the refusal is the database's own 42501.
      await client.execute('SAVEPOINT forged_write');
      let forgedRefused = false;
      let forgedCode = null;
      try {
        await client.query(
          'INSERT INTO ' + TENANT_TABLE + '(id, tenant_id, kind, body) VALUES ($1,$2,$3,$4)',
          [TENANT_FIXTURE.forged, TENANT_FIXTURE.b, 'probe', '{"tenant":"forged"}']
        );
      } catch (error) {
        forgedCode = error && error.code ? error.code : null;
        forgedRefused = forgedCode === '42501' || /row-level security/i.test(failure(error));
      }
      await client.execute('ROLLBACK TO SAVEPOINT forged_write');
      report.checks.forgedWriteRefused = forgedRefused;
      report.forgedWriteCode = forgedCode;

      // 5. A session with no claim matches no row: a missing claim is a
      //    denial, not a default-allow.
      await claim('');
      report.checks.noClaimDenied = (await count()) === 0;

      await client.execute('RESET ROLE');
      await client.execute('ROLLBACK');
    } catch (error) {
      try { await client.execute('ROLLBACK'); } catch { /* the connection is already broken */ }
      report.reasons.push(failure(error));
      return report;
    }

    const passed = Object.values(report.checks).every(Boolean);
    if (!passed) {
      report.reasons.push('TENANT_ISOLATION_NOT_PROVEN');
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
