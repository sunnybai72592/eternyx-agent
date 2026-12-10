import { openHostedKeyRing, parseHostedConnection, planTenantIsolation, resolveHostedConfiguration, hostedReadinessReport } from './hosted-topology.mjs';
import { rehearseTopology } from '../scripts/rehearse-hosted-topology.mjs';
import { randomBytes } from 'node:crypto';

// Operator CLI for the hosted production topology.
//
// The surface answers the four questions the hosted story had to answer:
// what the connection is, how the tenants are separated, whether a credential
// can be taken back, and what was actually verified. It never prints a
// password, a credential token or a connection string with a secret in it.
//
//   connection          the resolved connection posture, without the secret
//   plan <tenantId> <slug> ...   the tenant isolation plan
//   rehearse            prove the tenant separation on a disposable PostgreSQL
//   report              the readiness report, including what is unverified
//
// The connection comes from ETERNYX_HOSTED_DATABASE_URL and the project
// reference from ETERNYX_HOSTED_PROJECT_REF. The key ring path comes from
// ETERNYX_KEY_RING_PATH and its signing key from ETERNYX_KEY_RING_KEY.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/hosted-topology-cli.mjs connection | plan <tenantId> <slug> [...] | rehearse | report';

function keyRing() {
  const path = process.env.ETERNYX_KEY_RING_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('KEY_RING_PATH_REQUIRED');
  const secret = process.env.ETERNYX_KEY_RING_KEY;
  if (typeof secret !== 'string' || secret.length < 32) deny('KEY_RING_KEY_REQUIRED');
  return openHostedKeyRing(path, { mode: 'offline-rehearsal', key: Buffer.from(secret, 'utf8') });
}

function main([command, ...rest]) {
  if (!command || command === '--help') { console.log(usage); return; }
  if (command === 'connection') {
    if (rest.length) deny('INVALID_TOPOLOGY_COMMAND');
    say(resolveHostedConfiguration());
    return;
  }
  if (command === 'plan') {
    if (rest.length === 0 || rest.length % 2 !== 0) deny('INVALID_TENANT_ARGUMENTS');
    const tenants = [];
    for (let i = 0; i < rest.length; i += 2) tenants.push({ tenantId: rest[i], slug: rest[i + 1] });
    say(planTenantIsolation(tenants));
    return;
  }
  if (command === 'rehearse') {
    if (rest.length) deny('INVALID_TOPOLOGY_COMMAND');
    const result = rehearseTopology();
    say(result);
    if (result.status === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'report') {
    if (rest.length) deny('INVALID_TOPOLOGY_COMMAND');
    const configuration = resolveHostedConfiguration();
    const tenantPlan = planTenantIsolation([{ tenantId: '11111111-1111-4111-8111-111111111111', slug: 'rehearsal-tenant' }]);
    const ring = keyRing();
    try { say(hostedReadinessReport({ configuration, tenantPlan, keyRing: ring, rehearsal: rehearseTopology() })); }
    finally { ring.close(); }
    return;
  }
  deny('INVALID_TOPOLOGY_COMMAND');
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'TOPOLOGY_COMMAND_FAILED'); process.exitCode = 1; }
