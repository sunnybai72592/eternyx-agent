// The offline half of the privilege hardening drill.
//
// The drill itself runs against a real hosted PostgreSQL and is never
// exercised here, because a test that cannot reach the database cannot claim
// that the database was exercised. What is checked here is the part that can
// be checked without a network:
//
//   * the audit's questions are asked of every object and every role, and a
//     violation is reported with the schema, object, role and privilege that
//     name it, checked against a recording client that stands in for the
//     server;
//   * the audit is not fooled by an empty database: a database with no Agent
//     schema fails, and a database whose owner cannot read its own relations
//     fails the positive control;
//   * the hardening candidate revokes the objects, not only the schemas and
//     the default privileges — the mistake that let a live leak through;
//   * the drill's own assertions still say what it says, so the drill cannot
//     drift away from the contract it claims.
//
// What this does not close: it proves the audit asks the right questions and
// the candidate carries the right statements. It does not prove a real
// database answers them the way the recording client does — the drill does
// that, and only the drill.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {root} from '../src/hosted-connection.mjs';
import {
  AGENT_SCHEMA_PREFIX,
  API_ROLES,
  PUBLIC_ROLE,
  agentSchemas,
  auditEffectivePrivileges,
  applyPrivilegeHardening
} from '../src/hosted-privilege-audit.mjs';

const hardeningCandidate = readFileSync(join(root, 'db', 'privilege-hardening-candidate.sql'), 'utf8');
const identityCandidate = readFileSync(join(root, 'db', 'identity-candidate.sql'), 'utf8');
const missionCandidate = readFileSync(join(root, 'db', 'mission-candidate.sql'), 'utf8');
const drillSource = readFileSync(join(root, 'src', 'hosted-privilege-drill.mjs'), 'utf8');
const cleanupSource = readFileSync(join(root, 'src', 'hosted-drill-cleanup.mjs'), 'utf8');

// A client that records what it was asked and answers what the test says.
function recordingClient(answers = {}) {
  const calls = [];
  return {
    calls,
    closed: false,
    async query(text, parameters = []) {
      calls.push({text, parameters});
      for (const [pattern, answer] of Object.entries(answers)) {
        if (text.includes(pattern)) {
          if (answer instanceof Error) throw answer;
          return {rows: answer};
        }
      }
      return {rows: []};
    },
    async execute(text) {
      calls.push({text, parameters: []});
      return {rows: []};
    },
    async close() {
      this.closed = true;
    }
  };
}

test('the Agent schemas are found by their prefix and nothing else', async () => {
  const client = recordingClient({
    'from pg_namespace': [{nspname: 'eternyx_agent_mission'}, {nspname: 'eternyx_agent_identity'}]
  });
  const schemas = await agentSchemas(client);
  assert.deepEqual([...schemas].sort(), ['eternyx_agent_identity', 'eternyx_agent_mission']);
  assert.equal(AGENT_SCHEMA_PREFIX, 'eternyx_agent_');
});

test('the audit asks about every API role and about PUBLIC', async () => {
  const client = recordingClient({
    'from pg_namespace n, unnest': [],
    "c.relkind in ('r','v','m','f','p')": [],
    'from pg_proc p join pg_namespace n on n.oid = p.pronamespace,': [],
    'select current_user as u': [{u: 'neondb_owner'}]
  });
  const report = await auditEffectivePrivileges(client, {schemas: ['eternyx_agent_mission']});
  const roles = client.calls.find(call => call.text.includes('from pg_namespace n, unnest')).parameters[0];
  for (const role of [...API_ROLES, PUBLIC_ROLE]) {
    assert.ok(roles.includes(role), 'the audit must ask about ' + role);
  }
  assert.equal(report.schemas.length, 1);
  assert.ok(report.status === 'passed' || report.status === 'failed');
});

test('a database with no Agent schema fails the audit', async () => {
  const client = recordingClient({'from pg_namespace': []});
  const report = await auditEffectivePrivileges(client);
  assert.equal(report.status, 'failed');
  assert.ok(report.reasons.includes('NO_AGENT_SCHEMAS'));
});

test('a violation names the schema, the object, the role and the privilege', async () => {
  const client = recordingClient({
    'from pg_namespace n, unnest': [],
    "c.relkind in ('r','v','m','f','p')": [
      {schema: 'eternyx_agent_mission', name: 'charges', role: 'anon', privilege: 'SELECT'}
    ],
    'from pg_proc p join pg_namespace n on n.oid = p.pronamespace,': [],
    'select current_user as u': [{u: 'neondb_owner'}],
    'has_table_privilege($1, $2, $3)': [{p: 't'}]
  });
  const report = await auditEffectivePrivileges(client, {schemas: ['eternyx_agent_mission']});
  assert.equal(report.status, 'failed');
  assert.ok(report.reasons.includes('EFFECTIVE_PRIVILEGES_FOUND'));
  assert.equal(report.violations.length, 1);
  assert.deepEqual(report.violations[0], {
    schema: 'eternyx_agent_mission',
    object: 'eternyx_agent_mission.charges',
    role: 'anon',
    privilege: 'SELECT',
    kind: 'relation'
  });
});

test('an audit of an empty database is not a pass: the positive control must hold', async () => {
  const client = recordingClient({
    'from pg_namespace n, unnest': [],
    "c.relkind in ('r','v','m','f','p')": [],
    'from pg_proc p join pg_namespace n on n.oid = p.pronamespace,': [],
    'select current_user as u': [{u: 'neondb_owner'}],
    'has_table_privilege($1, $2, $3)': [{p: 'f'}]
  });
  const report = await auditEffectivePrivileges(client, {schemas: ['eternyx_agent_mission']});
  assert.equal(report.status, 'failed');
  assert.ok(report.reasons.includes('POSITIVE_CONTROL_FAILED'));
  assert.equal(report.positiveControl.ok, false);
});

test('the hardening candidate revokes the objects, not only the schemas', () => {
  // The mistake that let the live leak through: revoking the schema and the
  // default privileges and never the objects that already exist.
  assert.ok(hardeningCandidate.includes('REVOKE ALL ON ALL TABLES IN SCHEMA'));
  assert.ok(hardeningCandidate.includes('REVOKE ALL ON ALL SEQUENCES IN SCHEMA'));
  assert.ok(hardeningCandidate.includes('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA'));
  assert.ok(hardeningCandidate.includes('REVOKE ALL ON ALL ROUTINES IN SCHEMA'));
  // And PUBLIC is revoked unconditionally, so the property does not depend on
  // the platform's roles existing.
  assert.ok(hardeningCandidate.includes('FROM PUBLIC'));
  assert.ok(hardeningCandidate.includes('ALTER DEFAULT PRIVILEGES'));
  assert.ok(hardeningCandidate.includes('What this does not close'));
});

test('the identity and mission candidates revoke after their objects exist', () => {
  for (const candidate of [identityCandidate, missionCandidate]) {
    assert.ok(candidate.includes('REVOKE ALL ON ALL TABLES IN SCHEMA'));
    assert.ok(candidate.includes('REVOKE ALL ON ALL SEQUENCES IN SCHEMA'));
    assert.ok(candidate.includes('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA'));
    assert.ok(candidate.includes('FROM PUBLIC'));
    assert.ok(candidate.includes('What this does not close'));
    // The revoke of the objects must come after the last CREATE, or it
    // revokes nothing.
    assert.ok(
      candidate.lastIndexOf('REVOKE ALL ON ALL TABLES IN SCHEMA') > candidate.lastIndexOf('CREATE '),
      'the object revokes must come after the objects are created'
    );
  }
});

test('the hardening is applied from the migration an operator would apply', async () => {
  const client = recordingClient();
  const result = await applyPrivilegeHardening(client);
  assert.equal(result.applied, true);
  assert.equal(result.migration, 'supabase/migrations/20260106000700_agent_privilege_hardening.sql');
  // The forward fix reads the Agent schemas from the catalogue rather than
  // from a list written down when it was authored, so a schema added later is
  // hardened too.
  const applied = client.calls.find(call => call.text.includes('pg_namespace'));
  assert.ok(applied, 'the hardening must read the Agent schemas from the catalogue');
  assert.ok(
    applied.text.includes(AGENT_SCHEMA_PREFIX.replace(/_/g, '\\_')),
    'the hardening must reach the Agent schemas: ' + applied.text
  );
  // And the prefix it reads must reach every Agent schema this project
  // creates — the mission plane, the execution plane and the memory plane
  // included.
  const plan = readFileSync(join(root, 'scripts', 'build-hosted-migration.mjs'), 'utf8');
  const schemas = [...plan.matchAll(/schema:\s*'([^']+)'/g)].map(match => match[1]);
  assert.ok(schemas.length > 0, 'the migration plan must name its schemas');
  for (const schema of schemas) {
    assert.ok(
      schema.startsWith(AGENT_SCHEMA_PREFIX),
      'the Agent schema ' + schema + ' is outside the prefix the hardening reads'
    );
  }
  assert.ok(schemas.includes('eternyx_agent_mission'));
  assert.ok(schemas.includes('eternyx_agent_execution'));
  assert.ok(schemas.includes('eternyx_agent_memory'));
});

test('the drill separates a new schema from a legacy one and checks isolation', () => {
  assert.ok(drillSource.includes('A_NEWLY_CREATED_SCHEMA_WAS_NOT_CLEAN'));
  assert.ok(drillSource.includes('legacySchemas'));
  assert.ok(drillSource.includes('THE_TENANTS_WERE_NOT_ISOLATED'));
  assert.ok(drillSource.includes('THE_ACCOUNTS_WERE_NOT_ISOLATED'));
  assert.ok(drillSource.includes('THE_CREDENTIALS_WERE_NOT_ISOLATED'));
  // The two accounts must not share a secret, or the credential check would
  // be a claim about a secret nobody can tell apart.
  assert.ok(drillSource.includes('passwordA'));
  assert.ok(drillSource.includes('passwordB'));
  assert.ok(drillSource.includes('What this does not close'));
});

test('the drill cleans up only the schemas it created', () => {
  assert.ok(drillSource.includes('createdSchemas'));
  // The drop itself lives in the shared cleanup helper, which drops only the
  // schemas it is handed and reads their absence back.
  assert.ok(cleanupSource.includes('drop schema if exists'));
  assert.ok(cleanupSource.includes('pg_namespace'));
  // The drill hands the helper only the schemas it created.
  assert.ok(drillSource.includes('drops: createdSchemas'));
  assert.ok(!drillSource.includes('drop schema if exists eternyx_agent_lease'));
});
