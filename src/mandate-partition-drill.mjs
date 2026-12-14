import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { openAutonomySupervisor } from './autonomy-supervisor.mjs';
import { createMandateAuthorityServer } from './mandate-authority.mjs';
import { openMandateAuthorityClient } from './mandate-authority-client.mjs';
import { createPrincipalAuthority } from './principal.mjs';
import { createPartitionProxy } from './partition-proxy.mjs';

// The cross-host mandate partition drill.
//
// Every other proof that two hosts cannot both run a mandate was two callers
// in one process against one SQLite file. That proves the arbitration
// contract, and it does not prove what a host does when the link to the
// arbiter is gone. A file lock cannot arbitrate between machines either.
//
// This drill is the same cut the lease drill makes, applied to the mandate:
//
//   * a mandate authority (`src/mandate-authority.mjs`) listens on its own
//     TCP port and arbitrates the mandate ledger's slots, fences and action
//     keys;
//   * two mandate hosts are separate operating system processes, each
//     reaching the authority through its own TCP proxy, so a link can be cut
//     for one without touching the other;
//   * both hosts share one supervisor store, so the mandate they arbitrate is
//     the same approved mandate and not two copies with different ids;
//   * host A acquires the only slot under fence 1 and its link is cut. It
//     cannot release or reserve, because it cannot reach the authority;
//   * the grant expires while host A is cut off, and host B takes the slot
//     under a strictly higher fence;
//   * host A's link returns, and it is still refused: its grant is gone and
//     the authority answers `GRANT_DENIED`, so the partition did not let two
//     hosts run the same mandate;
//   * host B runs one real cycle through the authority, and the authority's
//     hash chain over the whole sequence verifies.
//
// A second phase keeps the link up and proves the duplicate-action rule across
// two live hosts: both hold a slot, both try the same derived action key, and
// exactly one is allowed to reserve it.
//
// Every host is a signed principal. Each host process is handed its own HMAC
// token in its environment, the authority verifies it against an operator key
// it holds only the verification side of, and a host-scoped call may only name
// the principal's own subject. The drill also probes the edge: a caller with
// no token and a caller with a token for the wrong host are both refused
// before the ledger is consulted.
//
// Both ends are authenticated. The authority signs every response with an
// HMAC over a fresh per-request nonce, the HTTP status and the exact response
// body, and each host verifies that signature before it trusts a byte. A
// rogue server on the same URL that cannot sign is refused with
// `MANDATE_AUTHORITY_UNVERIFIED`.
//
// What this does not close: the authority is one process on one machine, so
// "another host" is another process on loopback and not another machine; the
// socket has no TLS, so the link is readable and a bearer token read off it
// can be replayed; the response key is symmetric and shared with the hosts, so
// a host holding it could also sign as the authority; a host's token is a
// bearer credential in its process environment; the clock is one clock, so
// clock skew between hosts is not exercised; the proxy models a clean cut and
// not packet loss, a half-open link or a partition that hangs; a partition
// longer than the grant is indistinguishable from a dead host, so a slow host
// loses its slot by design; the supervisor store is shared, not replicated;
// and the authority is not a hosted database.
export const MANDATE_PARTITION_DRILL_SCHEMA = 'eternyx-mandate-partition-drill-v1';

const childModule = fileURLToPath(new URL('./mandate-partition-host.mjs', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');

function openChild({ world }) {
  const proxy = createPartitionProxy({ targetPort: world.port });
  let reader = null;
  let child = null;
  const pending = new Map();
  let nextId = 1;

  const start = async () => {
    const proxyPort = await proxy.listen();
    child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', childModule, JSON.stringify({
      authorityUrl: `http://127.0.0.1:${proxyPort}`,
      supervisorPath: world.supervisorPath,
      escalationPath: join(world.root, `escalation-${world.hostId}.db`),
      scope: world.scope,
      hostId: world.hostId,
      maxSlots: world.maxSlots,
      ttlMs: world.ttlMs,
      clockMs: world.clockMs,
      timeoutMs: 2000
    })], { stdio: ['pipe', 'pipe', 'inherit'], env: {
      ...process.env,
      ETERNYX_MANDATE_HOST_TOKEN: world.token,
      ETERNYX_MANDATE_AUTHORITY_RESPONSE_KEY: world.responseKey.toString('base64')
    } });
    reader = createInterface({ input: child.stdout });
    reader.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    });
    child.on('exit', () => {
      for (const [id, waiter] of pending) {
        pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.resolve({ id, ok: false, error: 'CHILD_EXITED' });
      }
    });
    return api;
  };

  const send = message => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error('HOST_RESPONSE_TIMEOUT'));
    }, 10000);
    pending.set(id, { resolve, timer });
    child.stdin.write(JSON.stringify({ id, ...message }) + '\n');
  });

  const close = async () => {
    try { await send({ op: 'close' }); } catch { /* the child may already be gone */ }
    try { child.stdin.end(); } catch { /* already ended */ }
    await new Promise(resolve => {
      if (!child || child.exitCode !== null) return resolve();
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } resolve(); }, 1000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    try { reader?.close(); } catch { /* reader already closed */ }
    await proxy.close();
  };

  const api = { proxy, send, close, get pid() { return child?.pid ?? null; } };
  return { start };
}

async function createWorld({ prefix, maxSlots, ttlMs, clockMs }) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const scope = { actor: 'partition-operator', tenant: 'local' };
  let now = clockMs;
  const supervisorPath = join(root, 'supervisor.db');
  const supervisor = openAutonomySupervisor(supervisorPath, { mode: 'local-rehearsal', scope, clock: () => now });
  const installed = supervisor.install({
    mandate: {
      mandateId: 'partition-mandate',
      objective: 'arbitrate one mandate across two hosts',
      level: 4,
      authorizedTools: ['reader'],
      maxCycles: 10,
      maxExecutions: 50,
      maxDurationMs: 600000,
      productionAccess: false,
      externalTransactions: false
    },
    principal: { level: 5 }
  });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  // The operator holds the HMAC key; the authority holds only the verifier.
  // Each host gets its own signed principal, and the token proves the subject
  // rather than naming it.
  const principals = createPrincipalAuthority({ key: randomBytes(32), clock: () => now });
  // The authority signs every response under its own key; each host verifies
  // that signature against the same key before trusting a byte.
  const responseKey = randomBytes(32);
  const tokens = {
    'host-a': principals.issue({ sub: 'host-a', tenant: scope.tenant, role: 'specialist', ttlMs: 3600000 }).token,
    'host-b': principals.issue({ sub: 'host-b', tenant: scope.tenant, role: 'specialist', ttlMs: 3600000 }).token
  };
  const authority = createMandateAuthorityServer({ ledgerPath: join(root, 'authority.db'), scope, clock: () => now, maxSlots: 16, principals, responseKey });
  const port = await authority.listen();

  const world = {
    root, scope, supervisor, supervisorPath, authority, principals, responseKey, tokens, port,
    mandateId: installed.id,
    maxSlots, ttlMs, clockMs
  };
  const kids = [];

  async function connect(hostId) {
    const token = tokens[hostId];
    if (typeof token !== 'string') throw Error('UNKNOWN_DRILL_HOST');
    const child = openChild({ world: { ...world, hostId, token } });
    const api = await child.start();
    kids.push(api);
    return api;
  }
  async function close() {
    // Teardown is best-effort: one failed close must not hide the drill's
    // real result or leak the other resources.
    for (const kid of kids) { try { await kid.close(); } catch { /* child already gone */ } }
    try { await authority.close(); } catch { /* authority already closed */ }
    try { principals.close(); } catch { /* principals already closed */ }
    try { supervisor.close(); } catch { /* closed with the world */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* temp dir already gone */ }
  }
  return { ...world, connect, close, advance: ms => { now += ms; } };
}

function recorder(checks) {
  return (name, ok, detail) => {
    checks.push({ name, ok, detail });
    if (!ok) throw Error('MANDATE_PARTITION_DRILL_FAILED:' + name + ':' + JSON.stringify(detail));
  };
}

async function exclusionPhase({ ttlMs, clockMs, checks }) {
  const record = recorder(checks);
  const world = await createWorld({ prefix: 'eternyx-mandate-partition-', maxSlots: 1, ttlMs, clockMs });
  try {
    const a = await world.connect('host-a');
    const b = await world.connect('host-b');

    // The authority authenticates its callers. A caller with no principal, a
    // principal that names a different host, and a valid principal whose role
    // lacks the execution capability are all refused before the ledger runs.
    const anonymous = openMandateAuthorityClient({ url: `http://127.0.0.1:${world.port}` });
    let anonymousError = null;
    try { await anonymous.claim({ mandateId: world.mandateId, hostId: 'host-a', ttlMs: 60000 }); }
    catch (error) { anonymousError = error.message; }
    record('a-caller-without-a-principal-is-refused',
      anonymousError === 'AUTHORITY_UNAUTHENTICATED', { error: anonymousError });

    const asHostA = openMandateAuthorityClient({ url: `http://127.0.0.1:${world.port}`, token: world.tokens['host-a'] });
    let mismatchError = null;
    try { await asHostA.claim({ mandateId: world.mandateId, hostId: 'host-b', ttlMs: 60000 }); }
    catch (error) { mismatchError = error.message; }
    record('a-principal-cannot-claim-another-hosts-identity',
      mismatchError === 'AUTHORITY_HOST_MISMATCH', { error: mismatchError });

    const observerToken = world.principals.issue({ sub: 'observer-host', tenant: world.scope.tenant, role: 'observer', ttlMs: 3600000 }).token;
    const observer = openMandateAuthorityClient({ url: `http://127.0.0.1:${world.port}`, token: observerToken });
    let capabilityError = null;
    try { await observer.claim({ mandateId: world.mandateId, hostId: 'observer-host', ttlMs: 60000 }); }
    catch (error) { capabilityError = error.message; }
    record('a-principal-without-the-execution-capability-is-refused',
      capabilityError === 'CAPABILITY_DENIED', { error: capabilityError });

    record('the-authority-requires-a-principal-on-every-call',
      world.authority.authenticated === true, { authenticated: world.authority.authenticated });

    // The authority also authenticates itself: a rogue server on a socket
    // that answers with a plausible body but cannot produce the response
    // signature is refused before the host trusts a byte.
    const rogue = createServer((req, res) => {
      const payload = JSON.stringify({ result: { hostId: 'host-a', state: 'held', slot: 0, fence: 1 } });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
    await new Promise((resolve, reject) => { rogue.once('error', reject); rogue.listen(0, '127.0.0.1', resolve); });
    let rogueError = null;
    try {
      const rogueClient = openMandateAuthorityClient({
        url: `http://127.0.0.1:${rogue.address().port}`,
        token: world.tokens['host-a'],
        authorityKey: world.responseKey
      });
      try { await rogueClient.claim({ mandateId: world.mandateId, hostId: 'host-a', ttlMs: 60000 }); }
      catch (error) { rogueError = error.message; }
    } finally {
      await new Promise(resolve => rogue.close(resolve));
    }
    record('a-rogue-authority-that-cannot-sign-is-refused',
      rogueError === 'MANDATE_AUTHORITY_UNVERIFIED', { error: rogueError });

    record('the-authority-signs-every-response',
      world.authority.responseSigned === true, { responseSigned: world.authority.responseSigned });

    const mandateA = await a.send({ op: 'mandate' });
    const mandateB = await b.send({ op: 'mandate' });
    record('both-hosts-see-the-one-approved-mandate',
      mandateA.ok === true && mandateB.ok === true && mandateA.body === world.mandateId && mandateB.body === world.mandateId,
      { hostA: mandateA.body, hostB: mandateB.body, expected: world.mandateId });

    const acquired = await a.send({ op: 'acquire' });
    record('host-a-acquires-through-its-own-socket',
      acquired.ok === true && typeof acquired.body.fence === 'number' && acquired.body.slot === 0,
      acquired);
    const fenceA = acquired.body.fence;

    a.proxy.sever();
    record('the-link-to-host-a-is-severed', a.proxy.severed === true, { severed: a.proxy.severed });

    const severedRelease = await a.send({ op: 'release' });
    record('a-cut-off-host-cannot-release',
      severedRelease.ok === false && severedRelease.error === 'MANDATE_AUTHORITY_UNREACHABLE',
      severedRelease);

    const severedReserve = await a.send({
      op: 'reserve', mandateId: world.mandateId, fence: fenceA,
      kind: 'execute', target: 'shared-item', bodyHash: sha('shared-body')
    });
    record('a-cut-off-host-cannot-reserve-an-action',
      severedReserve.ok === false && severedReserve.error === 'MANDATE_AUTHORITY_UNREACHABLE',
      severedReserve);

    // The grant expires while host A is unreachable. That is the only safe
    // reading of a host that cannot be reached.
    world.advance(ttlMs + 250);

    const takeover = await b.send({ op: 'acquire' });
    record('host-b-takes-the-slot-over-after-expiry-under-a-higher-fence',
      takeover.ok === true && takeover.body.fence > fenceA,
      takeover);
    const fenceB = takeover.body.fence;

    // Restore host A's link. The partition is over, but its grant is dead.
    a.proxy.restore();
    const restoredRelease = await a.send({ op: 'release' });
    record('a-restored-host-cannot-release-a-dead-grant',
      restoredRelease.ok === false && restoredRelease.error === 'GRANT_DENIED',
      restoredRelease);

    const staleReserve = await a.send({
      op: 'reserve', mandateId: world.mandateId, fence: fenceA,
      kind: 'execute', target: 'shared-item', bodyHash: sha('shared-body')
    });
    record('a-restored-host-cannot-reserve-under-a-dead-grant',
      staleReserve.ok === false && staleReserve.error === 'GRANT_DENIED',
      staleReserve);

    // Host B runs one real cycle through the authority: the arbitration, the
    // reservation and the settlement are all over the socket.
    const cycle = await b.send({
      op: 'cycle',
      item: { id: 'shared-item', store: 'partition-store', reviewHash: sha('review-1'), tool: 'reader' }
    });
    record('host-b-runs-a-cycle-through-the-authority',
      cycle.ok === true && cycle.body.outcome === 'completed' &&
      Array.isArray(cycle.body.reservations) && cycle.body.reservations.length === 1 &&
      cycle.body.reservations[0].reserved === true,
      cycle);

    const actions = await b.send({ op: 'actions', mandateId: world.mandateId });
    record('the-cycle-left-exactly-one-settled-action',
      actions.ok === true && actions.body.length === 1 && actions.body[0].state === 'settled',
      actions.body);

    const verification = world.authority.authority.verify();
    record('the-authority-chain-verifies-after-the-partition',
      verification.valid === true && verification.entries >= 5,
      verification);

    const kinds = world.authority.authority.events(200).map(event => event.kind);
    record('the-partition-and-the-takeover-are-in-the-record',
      kinds.includes('grant.expired') && kinds.includes('grant.acquired') &&
      kinds.includes('action.reserved') && kinds.includes('action.settled'),
      kinds);

    return {
      hostA: { fence: fenceA, releasedAfterSever: severedRelease.ok, reservedAfterSever: severedReserve.ok },
      hostB: { fence: fenceB, takeover: true, cycleOutcome: cycle.body?.outcome ?? null },
      authentication: {
        required: world.authority.authenticated === true,
        tokenBound: true,
        rejectedWithoutToken: anonymousError === 'AUTHORITY_UNAUTHENTICATED',
        rejectedCrossHost: mismatchError === 'AUTHORITY_HOST_MISMATCH',
        rejectedWithoutCapability: capabilityError === 'CAPABILITY_DENIED',
        authorityResponseSigned: world.authority.responseSigned === true,
        rogueAuthorityRefused: rogueError === 'MANDATE_AUTHORITY_UNVERIFIED'
      },
      chainValid: verification.valid === true,
      chainEntries: verification.entries,
      eventKinds: kinds
    };
  } finally {
    await world.close();
  }
}

async function duplicateActionPhase({ ttlMs, clockMs, checks }) {
  const record = recorder(checks);
  const world = await createWorld({ prefix: 'eternyx-mandate-duplicate-', maxSlots: 2, ttlMs, clockMs });
  try {
    const a = await world.connect('host-a');
    const b = await world.connect('host-b');

    const grantA = await a.send({ op: 'acquire' });
    const grantB = await b.send({ op: 'acquire' });
    record('two-live-hosts-hold-two-slots',
      grantA.ok === true && grantB.ok === true && grantA.body.fence !== grantB.body.fence,
      { hostA: grantA.body, hostB: grantB.body });

    const bodyHash = sha('contended-body');
    const first = await a.send({
      op: 'reserve', mandateId: world.mandateId, fence: grantA.body.fence,
      kind: 'execute', target: 'contended-item', bodyHash
    });
    record('the-first-host-reserves-the-contended-action',
      first.ok === true && first.body.reserved === true,
      first);

    const second = await b.send({
      op: 'reserve', mandateId: world.mandateId, fence: grantB.body.fence,
      kind: 'execute', target: 'contended-item', bodyHash
    });
    record('the-second-host-is-refused-the-same-action',
      second.ok === true && second.body.reserved === false && second.body.reason === 'DUPLICATE_ACTION',
      second);

    const settled = await a.send({
      op: 'settle', actionKey: first.body.action.actionKey,
      fence: grantA.body.fence, resultHash: sha('contended-done')
    });
    record('the-reserving-host-settles-the-action-once',
      settled.ok === true && settled.body.state === 'settled',
      settled);

    const actions = world.authority.ledger.actions(world.mandateId);
    record('the-contended-action-exists-once',
      actions.length === 1 && actions[0].state === 'settled',
      actions);

    const verification = world.authority.authority.verify();
    record('the-authority-chain-verifies-after-the-contention',
      verification.valid === true,
      verification);

    const kinds = world.authority.authority.events(200).map(event => event.kind);
    record('the-duplicate-refusal-is-in-the-record',
      kinds.includes('action.duplicate'),
      kinds);

    return {
      hostA: { fence: grantA.body.fence },
      hostB: { fence: grantB.body.fence },
      duplicateRefused: second.body.reason === 'DUPLICATE_ACTION',
      actions: actions.length,
      chainValid: verification.valid === true
    };
  } finally {
    await world.close();
  }
}

export async function runMandatePartitionDrill({ ttlMs = 1000, clockMs = 1700000000000 } = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 3600000) throw Error('INVALID_MANDATE_PARTITION_TTL');
  if (!Number.isSafeInteger(clockMs) || clockMs < 0) throw Error('INVALID_MANDATE_PARTITION_CLOCK');

  const checks = [];
  const exclusion = await exclusionPhase({ ttlMs, clockMs, checks });
  const duplicate = await duplicateActionPhase({ ttlMs, clockMs, checks });

  return {
    schema: MANDATE_PARTITION_DRILL_SCHEMA,
    passed: true,
    observed: {
      exclusion,
      duplicateAction: duplicate,
      authentication: exclusion.authentication,
      twoHostProcesses: true,
      twoProxies: true,
      sharedSupervisor: true
    },
    checks,
    mandateNetworkPartitionExercised: true,
    duplicateActionPreventedAcrossHosts: true,
    authenticatedPrincipal: true,
    authorityAuthenticated: true,
    transportEncrypted: false,
    clientVerifiesAuthority: true,
    twoMachines: false,
    realRemoteHost: false,
    hostedDatabase: false,
    whatThisDoesNotClose: 'What this does not close: the authority is one process on one machine, so "another host" is another process on loopback and not another machine; each host proves possession of a per-host signed principal and verifies the authority\'s signature over a fresh nonce and the exact response body, so both ends are authenticated, but the socket has no TLS so the link is readable and a token read off it can be replayed; the response key is symmetric and shared with the hosts, so a host holding it could also sign as the authority; a host token and the response key are bearer secrets in its process environment; the clock is one clock, so clock skew between hosts is not exercised; the proxy models a clean cut and not packet loss, a half-open link or a partition that hangs; a partition longer than the grant is indistinguishable from a dead host, so a slow host loses its slot by design; the supervisor store is shared, not replicated; and the authority is not a hosted database.'
  };
}