// The Agent's schemas, hardened and proved.
//
// The privilege a database hands out by default is not the privilege the
// repository promises. A managed database may give `anon`, `authenticated`
// and `service_role` a `SELECT` on a new view, and a schema migrated before
// the revocations were added still holds what it was given. So this drill
// does three things against a real database:
//
//   1. it creates the mission and identity schemas — every table, sequence
//      and view of both — and audits the *effective* privileges of every API
//      role over every one of those objects;
//   2. it grants a privilege on purpose, shows that the audit sees it, and
//      then applies the forward hardening migration and shows that the audit
//      sees it gone. A hardening that was never seen to fail is a hardening
//      nobody has proved works;
//   3. it proves tenant and account isolation: a mission written under one
//      tenant is invisible to another, a mission written by one account is
//     invisible to another, and one account's password does not open
//     another account's session.
//
// The drill cleans up only what it created: the rows it wrote, and the
// schemas it created. It never drops a schema it did not create.
//
// What this does not close: it reads the database's own catalogue and it
// proves the isolation the schema enforces, but it does not prove that the
// platform's own edge exposes no route to these tables — the API isolation
// drill proves the runtime refusal, and neither of them proves the HTTP
// surface has no route. The privilege audit reads the privileges as they
// are at that moment, so a migration applied after it is not covered by it,
// which is why this is a gate leg and not a one-time check. The identities
// here are drill identities in the rehearsal database, not people.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root, resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';
import { auditEffectivePrivileges, applyPrivilegeHardening, agentSchemas } from './hosted-privilege-audit.mjs';
import { createHostedThreadStore, MISSION_SCHEMA } from './muse/hosted-thread-store.mjs';
import { createHostedIdentityStore, IDENTITY_SCHEMA } from './hosted-identity-service.mjs';
import { finalizeDrillReport, runVerifiedCleanup } from './hosted-drill-cleanup.mjs';

const IDENTITY_CANDIDATE = 'db/identity-candidate.sql';
const MISSION_CANDIDATE = 'db/mission-candidate.sql';

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

async function ensureSchema(client, schema, candidate) {
  const found = await client.query("select nspname from pg_namespace where nspname='" + schema + "'");
  if (found.rows.length) return { applied: false, schema };
  const sql = readFileSync(join(root, candidate), 'utf8');
  await client.execute(sql);
  return { applied: true, schema };
}

export async function runHostedPrivilegeDrill({
  databaseUrl,
  target = 'rehearsal',
  suffix = String(Date.now())
} = {}) {
  const { database, identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const stamp = 'privilege-drill-' + suffix;
  const scopeA = { actor: stamp + '-a', tenant: stamp + '-t1' };
  const scopeOtherTenant = { actor: stamp + '-a', tenant: stamp + '-t2' };
  const scopeOtherAccount = { actor: stamp + '-b', tenant: stamp + '-t1' };
  const emailA = stamp + '-a@eternyx.invalid';
  const emailB = stamp + '-b@eternyx.invalid';
  const passwordA = 'drill password A ' + suffix;
  const passwordB = 'drill password B ' + suffix;
  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    schemas: { created: [], existing: [] },
    audit: {
      before: null,
      deliberateGrant: { applied: false, detected: false },
      afterHardening: null
    },
    isolation: {
      tenantIsolation: false,
      accountIsolation: false,
      credentialIsolation: false
    },
    cleanup: 'not-attempted',
    cleanupVerified: false,
    cleanupDetail: null,
    workCompleted: false,
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: it reads the database\'s own catalogue and proves the isolation the schema ' +
      'enforces, but it does not prove that the platform\'s own edge exposes no route to these tables — the API ' +
      'isolation drill proves the runtime refusal and neither proves the HTTP surface has no route; the privilege ' +
      'audit reads the privileges as they are at that moment, so a migration applied after it is not covered by ' +
      'it; the identities here are drill identities in the rehearsal database and not people; and the release ' +
      'gate still reports `productionReady: false`.'
  };

  let client = null;
  const createdSchemas = [];
  let cleanup = { status: 'failed', verified: false, reasons: ['CLEANUP_NOT_REACHED'], detail: null };
  try {
    client = await connectPostgres({ url: databaseUrl, ca: transport.sslrootcert, applicationName: 'eternyx-agent-privilege-drill' });
    report.externalActions = true;

    // The schemas must exist before their privileges can be audited: the
    // requirement is about the privileges of the objects that were created.
    const identity = await ensureSchema(client, IDENTITY_SCHEMA, IDENTITY_CANDIDATE);
    const mission = await ensureSchema(client, MISSION_SCHEMA, MISSION_CANDIDATE);
    if (identity.applied) createdSchemas.push(IDENTITY_SCHEMA);
    if (mission.applied) createdSchemas.push(MISSION_SCHEMA);
    report.schemas.created = [...createdSchemas];
    report.schemas.existing = (await agentSchemas(client)).filter(name => !createdSchemas.includes(name));

    // 1. The audit of every effective privilege over every object.
    //
    // Two different questions, kept apart on purpose:
    //
    //   * a schema this drill created must be clean the moment it is
    //     created — that is the candidate's own job, and a leak there is a
    //     failure of the candidate, not of the forward migration;
    //   * a schema that was already there may still hold what the platform
    //     handed it before the revocations existed. Those are legacy
    //     violations and the forward migration exists to clear them, so
    //     they are counted and reported, not failed on the spot.
    const created = createdSchemas.length ? await auditEffectivePrivileges(client, { schemas: createdSchemas }) : null;
    const before = await auditEffectivePrivileges(client);
    const legacySchemas = [...new Set(before.violations.map(violation => violation.schema))]
      .filter(schema => !createdSchemas.includes(schema));
    report.audit.before = {
      status: created ? created.status : 'passed',
      schemas: before.schemas,
      createdSchemas: createdSchemas,
      legacySchemas,
      checked: before.checked,
      violations: before.violations.length,
      legacyViolations: before.violations.filter(violation => legacySchemas.includes(violation.schema)).length,
      positiveControl: before.positiveControl.ok
    };
    if (created && created.status !== 'passed') {
      report.reasons.push('A_NEWLY_CREATED_SCHEMA_WAS_NOT_CLEAN');
    }

    // 2. The negative control: a privilege given on purpose must be seen.
    //
    // A hardening nobody has seen fail is a hardening nobody has proved.
    const roles = await client.query("select rolname from pg_roles where rolname = 'anon'");
    if (roles.rows.length) {
      await client.execute('grant select on ' + MISSION_SCHEMA + '.charges to anon;');
      report.audit.deliberateGrant.applied = true;
      const during = await auditEffectivePrivileges(client);
      const seen = during.violations.some(violation =>
        violation.schema === MISSION_SCHEMA &&
        violation.object === MISSION_SCHEMA + '.charges' &&
        violation.role === 'anon' &&
        violation.privilege === 'SELECT');
      report.audit.deliberateGrant.detected = seen;
      if (!seen) report.reasons.push('THE_AUDIT_DID_NOT_SEE_THE_DELIBERATE_GRANT');
    } else {
      report.reasons.push('NO_API_ROLE_TO_GRANT_TO');
    }

    // The forward migration for a database that was migrated before the
    // revocations existed.
    const hardening = await applyPrivilegeHardening(client);
    if (!hardening.applied) report.reasons.push('THE_HARDENING_MIGRATION_FAILED');
    const after = await auditEffectivePrivileges(client);
    report.audit.afterHardening = {
      status: after.status,
      violations: after.violations.length,
      positiveControl: after.positiveControl.ok,
      applied: hardening.applied
    };
    if (after.status !== 'passed') report.reasons.push('THE_HARDENING_DID_NOT_CLEAN_THE_PRIVILEGES');

    // 3. Tenant and account isolation.
    const store = createHostedThreadStore({ client });
    await store.openThread(scopeA, { threadId: 'm1', title: 'Tenant A', objective: 'measure "red blue"' });
    await store.openThread(scopeOtherTenant, { threadId: 'm1', title: 'Tenant B', objective: 'measure "red blue"' });
    await store.openThread(scopeOtherAccount, { threadId: 'm1', title: 'Account B', objective: 'measure "red blue"' });
    const sameScope = await store.thread(scopeA, 'm1');
    const otherTenant = await store.thread(scopeOtherTenant, 'm1');
    const otherAccount = await store.thread(scopeOtherAccount, 'm1');
    report.isolation.tenantIsolation =
      sameScope !== null && sameScope.title === 'Tenant A' &&
      otherTenant !== null && otherTenant.title === 'Tenant B' &&
      otherAccount !== null && otherAccount.title === 'Account B';
    // The same thread id in three scopes is three missions, and a mission of
    // one scope is never listed with another.
    const listedA = await store.missions(scopeA);
    const listedOtherTenant = await store.missions(scopeOtherTenant);
    report.isolation.tenantIsolation = report.isolation.tenantIsolation &&
      listedA.length === 1 && listedA[0].title === 'Tenant A' &&
      listedOtherTenant.length === 1 && listedOtherTenant[0].title === 'Tenant B';

    // The accounts: two identities with two *different* secrets, and neither
    // may open the other's door.
    //
    // The two accounts must not share a password: if they did, "one account's
    // password does not open the other's session" would be a claim about a
    // secret nobody can tell apart. So each account has its own secret, and
    // the drill checks all three things: the right secret opens the right
    // account, the other account's secret does not open it, and the other
    // secret does not open the other account either.
    const identities = createHostedIdentityStore({ client });
    const accountA = await identities.register({ email: emailA, password: passwordA });
    const accountB = await identities.register({ email: emailB, password: passwordB });
    const sessionA = await identities.openSession(accountA);
    const resolved = await identities.session(sessionA.token);
    report.isolation.accountIsolation =
      resolved !== null && resolved.account.id === accountA.id && accountA.id !== accountB.id;
    const opensOwn = await identities.authenticate({ email: emailA, password: passwordA }).then(
      account => account !== null && account.id === accountA.id,
      () => false
    );
    const refused = await identities.authenticate({ email: emailA, password: passwordB }).then(
      () => false,
      error => failure(error) === 'INVALID_CREDENTIALS'
    );
    const opensOtherOwn = await identities.authenticate({ email: emailB, password: passwordB }).then(
      account => account !== null && account.id === accountB.id,
      () => false
    );
    report.isolation.credentialIsolation = opensOwn && refused && opensOtherOwn;
    report.isolation.credentialDetail = {
      ownSecretOpensOwnAccount: opensOwn,
      otherSecretRefused: refused,
      otherOwnSecretOpensOtherAccount: opensOtherOwn
    };

    if (!report.isolation.tenantIsolation) report.reasons.push('THE_TENANTS_WERE_NOT_ISOLATED');
    if (!report.isolation.accountIsolation) report.reasons.push('THE_ACCOUNTS_WERE_NOT_ISOLATED');
    if (!report.isolation.credentialIsolation) report.reasons.push('THE_CREDENTIALS_WERE_NOT_ISOLATED');

    report.workCompleted = true;
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    // The drill cleans up only what it created: its own rows, and the
    // schemas it created. A schema that was already there is left alone.
    cleanup = await runVerifiedCleanup(client, {
      deletes: [
        {
          label: 'missions',
          sql: 'delete from ' + MISSION_SCHEMA + '.missions where actor like $1',
          parameters: [stamp + '-%']
        },
        {
          label: 'accounts',
          sql: 'delete from ' + IDENTITY_SCHEMA + '.accounts where email like $1',
          parameters: [stamp + '-%']
        }
      ],
      // The read-back is independent of the delete: the rows are counted
      // again, and a delete that silently did nothing must not pass.
      verifications: [
        {
          label: 'missions',
          sql: 'select count(*)::int as count from ' + MISSION_SCHEMA + '.missions where actor like $1',
          parameters: [stamp + '-%']
        },
        {
          label: 'accounts',
          sql: 'select count(*)::int as count from ' + IDENTITY_SCHEMA + '.accounts where email like $1',
          parameters: [stamp + '-%']
        }
      ],
      drops: createdSchemas
    });
    report.cleanupDetail = cleanup.detail;
    try { if (client) await client.close(); } catch { /* nothing left to close */ }
  }
  // The verdict is calculated after the cleanup has run, so a cleanup that
  // failed can never be reported as a pass. A reason is a failure: the drill
  // does not pass with a caveat.
  finalizeDrillReport(report, cleanup);
  return report;
}
