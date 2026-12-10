// The hosted execution rehearsal: one store, two hosts, one tenant.
//
// The hosted subsystem has a contract for cross-host takeover and no code
// that performs it. This rehearsal performs it with two real operating
// system processes against one SQLite file.
//
// The shape of the rehearsal:
//
//   * Host A is a separate process. It submits work for tenant `alpha`
//     under a signed principal, claims it with a lease, and then dies
//     without settling. The work item survives the process.
//
//   * The parent waits until the lease is expired. Host B is a second
//     separate process. It takes the work over with a strictly higher
//     fence and settles it.
//
//   * Host A's fence is dead afterwards. Its settle attempt is refused.
//
//   * A principal for tenant `beta` sees nothing at all and cannot even
//     reach host A's work: the work is keyed by the tenant the principal
//     signed, not by a caller-supplied label.
//
//   * The event log is a hash chain across both processes and it verifies.
//
// What this does not close: the two hosts are two processes on one machine
// against one filesystem, not two machines in different failure domains.
// There is no network partition, no clock skew between hosts, no replicated
// store, no database failover and no PostgreSQL row-level security. The
// tenant is a signed string rather than the UUID the hosted policy expects
// in its session claim, so the bridge from a verified principal to
// `app.tenant_id` is still not built. This rehearsal does not make
// `hostedExecutionVerified` true; the release gate still reports the
// hosted execution as unverified against a real hosted platform.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHostedExecution, issueHostedPrincipal } from './hosted-execution.mjs';
import { createPrincipalAuthority } from './principal.mjs';

const HOSTED_MODULE = new URL('./hosted-execution.mjs', import.meta.url).href;
const PRINCIPAL_MODULE = new URL('./principal.mjs', import.meta.url).href;

// A separate process, given only the store path, the signing key and its
// own arguments. It never receives the parent's token.
function runHost(script, args, { timeout = 20000 } = {}) {
  const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, ...args], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 1024 * 1024
  });
  return JSON.parse(out.trim().split('\n').at(-1));
}

const HOST_SCRIPT = `
 import {openHostedExecution,issueHostedPrincipal} from ${JSON.stringify(HOSTED_MODULE)};
 import {createPrincipalAuthority} from ${JSON.stringify(PRINCIPAL_MODULE)};
 const [path,keyHex,tenant,subject,action,workId,hostId,claimId,fence,result]=process.argv.slice(1);
 const authority=createPrincipalAuthority({key:Buffer.from(keyHex,'hex')});
 const store=openHostedExecution(path,{leaseMs:300});
 try{
  const token=issueHostedPrincipal(authority,{subject,tenant});
  const out={};
  if(action==='submit'){out.claim=store.submit({authority,token,workId,objective:'Verify hosted cross-host takeover'});}
  else if(action==='claim'){out.claim=store.claim({authority,token,workId,hostId});}
  else if(action==='settle'){out.claim=store.settle({authority,token,workId,claimId,fence:Number(fence),result});}
  else if(action==='list'){out.claim=store.list({authority,token});}
  else{throw Error('UNKNOWN_HOST_ACTION');}
  process.stdout.write(JSON.stringify(out)+'\\n');
 }finally{store.close();}
`;

// Rehearse the hosted execution path end to end and report what was
// observed. The report is honest about what was and was not exercised.
export async function rehearseHostedExecution() {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-hosted-execution-'));
  const path = join(root, 'hosted-execution.sqlite');
  const key = randomBytes(48);
  const keyHex = key.toString('hex');
  const workId = 'work-alpha-1';
  const checks = [];
  const record = (name, ok, detail) => { checks.push({ name, ok, detail }); if (!ok) throw Error('HOSTED_EXECUTION_REHEARSAL_FAILED:' + name); };

  try {
    mkdirSync(root, { recursive: true });
    const authority = createPrincipalAuthority({ key });
    const alpha = issueHostedPrincipal(authority, { subject: 'operator-alpha', tenant: 'alpha' });
    const beta = issueHostedPrincipal(authority, { subject: 'operator-beta', tenant: 'beta' });
    const store = openHostedExecution(path, { leaseMs: 300 });

    try {
      // Host A: a separate process that submits and claims, then dies.
      const a = runHost(HOST_SCRIPT, [path, keyHex, 'alpha', 'operator-alpha', 'submit', workId, 'host-a', '', '', '']);
      record('host-a-submitted', a.claim?.state === 'pending' && a.claim?.tenant === 'alpha', JSON.stringify(a.claim));
      const aClaim = runHost(HOST_SCRIPT, [path, keyHex, 'alpha', 'operator-alpha', 'claim', workId, 'host-a', '', '', '']);
      record('host-a-claimed', typeof aClaim.claim?.fence === 'number' && aClaim.claim?.hostId === 'host-a' && aClaim.claim?.takeover === false, JSON.stringify(aClaim.claim));

      // The work survived the death of the process that wrote it.
      const survived = store.inspect({ authority, token: alpha, workId });
      record('work-survived-host-death', survived.host_id === 'host-a' && survived.state === 'leased', JSON.stringify(survived));

      // A principal of another tenant sees nothing and cannot reach the work.
      const betaList = store.list({ authority, token: beta });
      record('foreign-tenant-sees-nothing', Array.isArray(betaList) && betaList.length === 0, JSON.stringify(betaList));
      let foreignError = null;
      try { store.claim({ authority, token: beta, workId, hostId: 'host-beta' }); } catch (error) { foreignError = error.message; }
      record('foreign-tenant-cannot-claim', foreignError === 'HOSTED_WORK_NOT_FOUND', String(foreignError));

      // Wait for the lease to expire so the takeover is a real takeover.
      const waitUntil = aClaim.claim.leaseUntil + 60;
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      while (Date.now() < waitUntil) await sleep(25);

      // Host B: a second separate process that takes the work over.
      const b = runHost(HOST_SCRIPT, [path, keyHex, 'alpha', 'operator-alpha', 'claim', workId, 'host-b', '', '', '']);
      record('host-b-took-over', b.claim?.takeover === true && b.claim?.fence > aClaim.claim.fence && b.claim?.previousHostId === 'host-a', JSON.stringify(b.claim));

      // Host A's fence is dead: it cannot settle the work afterwards.
      let staleError = null;
      try {
        store.settle({ authority, token: alpha, workId, claimId: aClaim.claim.claimId, fence: aClaim.claim.fence, result: 'stale result' });
      } catch (error) { staleError = error.message; }
      record('stale-fence-cannot-settle', staleError === 'HOSTED_FENCE_LOST', String(staleError));

      // Host B settles the work, in its own process.
      const settled = runHost(HOST_SCRIPT, [path, keyHex, 'alpha', 'operator-alpha', 'settle', workId, 'host-b', b.claim.claimId, String(b.claim.fence), 'settled by host-b']);
      record('host-b-settled', settled.claim?.state === 'settled', JSON.stringify(settled.claim));

      const final = store.inspect({ authority, token: alpha, workId });
      record('work-settled-with-result', final.state === 'settled' && final.result === 'settled by host-b' && final.fence === b.claim.fence, JSON.stringify(final));

      const events = store.events({ authority, token: alpha, workId });
      const kinds = events.map(event => event.kind);
      record('event-chain-complete', ['submitted', 'claimed', 'taken-over', 'settled'].every(kind => kinds.includes(kind)), JSON.stringify(kinds));

      const verification = store.verify();
      record('event-chain-verifies', verification.valid === true && verification.events >= 4, JSON.stringify(verification));

      const betaAfter = store.list({ authority, token: beta });
      record('foreign-tenant-still-blind', Array.isArray(betaAfter) && betaAfter.length === 0, JSON.stringify(betaAfter));

      return {
        passed: true,
        checks,
        observed: {
          hosts: ['host-a', 'host-b'],
          processes: 3,
          tenant: 'alpha',
          foreignTenant: 'beta',
          fences: { hostA: aClaim.claim.fence, hostB: b.claim.fence },
          events: verification.events,
          chainValid: verification.valid
        },
        hostedExecutionVerified: false,
        notExercised: [
          'two machines in separate failure domains',
          'network partition between hosts',
          'clock skew between hosts',
          'replicated store or database failover',
          'PostgreSQL row-level security with app.tenant_id',
          'a real hosted platform'
        ]
      };
    } finally {
      store.close();
    }
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* the temporary directory is disposable */ }
  }
}
