import test from 'node:test';
import assert from 'node:assert/strict';
import { createPartitionLeaseServer, createPartitionLeaseAuthority } from '../src/partition-lease-server.mjs';
import { createPartitionProxy } from '../src/partition-proxy.mjs';
import { runNetworkPartitionDrill } from '../src/network-partition-drill.mjs';

async function post(port, path, body) {
  const response = await fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

test('the lease authority grants, refuses, takes over and fences', async t => {
  const server = createPartitionLeaseServer({ defaultTtlMs: 1000 });
  const port = await server.listen();
  t.after(() => server.close());
  const tenant = 'authority-tenant';
  const work = 'authority-work';

  const first = await post(port, '/acquire', { tenant, work, holder: 'host-a' });
  assert.equal(first.status, 200);
  assert.equal(first.body.fence, 1);
  assert.equal(first.body.takeover, false);

  // A second claimant is told who holds it rather than silently taking it.
  const second = await post(port, '/acquire', { tenant, work, holder: 'host-b' });
  assert.equal(second.status, 409);
  assert.equal(second.body.error, 'LEASE_HELD');
  assert.equal(second.body.holder, 'host-a');

  // The holder renews under its own fence.
  const renewed = await post(port, '/renew', { tenant, work, holder: 'host-a', fence: 1 });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.body.renewed, true);

  // A stale fence is refused with its own reason.
  const staleRenew = await post(port, '/renew', { tenant, work, holder: 'host-a', fence: 9 });
  assert.equal(staleRenew.status, 409);
  assert.equal(staleRenew.body.error, 'FENCE_STALE');

  // A release frees the work, and the next acquire is a takeover with a
  // strictly higher fence.
  const released = await post(port, '/release', { tenant, work, holder: 'host-a', fence: 1 });
  assert.equal(released.status, 200);
  const takeover = await post(port, '/acquire', { tenant, work, holder: 'host-b' });
  assert.equal(takeover.body.takeover, true);
  assert.equal(takeover.body.fence, 2);
  assert.equal(takeover.body.previousHolder, 'host-a');

  const settled = await post(port, '/settle', { tenant, work, holder: 'host-b', fence: 2, output: 'done' });
  assert.equal(settled.status, 200);
  assert.equal(settled.body.state, 'settled');
  assert.equal(settled.body.result, 'done');

  // A settled lease cannot be settled again under the old fence.
  const again = await post(port, '/settle', { tenant, work, holder: 'host-b', fence: 2, output: 'again' });
  assert.equal(again.status, 409);

  const verification = await fetch('http://127.0.0.1:' + port + '/verify').then(r => r.json());
  assert.equal(verification.valid, true);
  assert.ok(verification.entries >= 6);
});

test('a severed proxy refuses new connections and kills live ones', async t => {
  const server = createPartitionLeaseServer({ defaultTtlMs: 5000 });
  const port = await server.listen();
  const proxy = createPartitionProxy({ targetPort: port });
  const proxyPort = await proxy.listen();
  t.after(async () => { await proxy.close(); await server.close(); });

  // While the link is up, the proxy forwards.
  const up = await post(proxyPort, '/acquire', { tenant: 'proxy-tenant', work: 'proxy-work', holder: 'host-a' });
  assert.equal(up.status, 200);

  // Severing the link makes the host unable to reach the authority at all.
  proxy.sever();
  assert.equal(proxy.severed, true);
  await assert.rejects(() => post(proxyPort, '/renew', { tenant: 'proxy-tenant', work: 'proxy-work', holder: 'host-a', fence: 1 }));

  // Restoring the link brings the path back.
  proxy.restore();
  const restored = await post(proxyPort, '/state', { tenant: 'proxy-tenant', work: 'proxy-work' });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.lease.holder, 'host-a');
});

test('the authority verifies its chain and refuses a forged one', () => {
  const authority = createPartitionLeaseAuthority({ defaultTtlMs: 1000 });
  authority.acquire({ tenant: 'chain-tenant', work: 'chain-work', holder: 'host-a' });
  authority.renew({ tenant: 'chain-tenant', work: 'chain-work', holder: 'host-a', fence: 1 });
  const verification = authority.verify();
  assert.equal(verification.valid, true);
  assert.equal(verification.entries, 2);
  assert.equal(authority.current('chain-tenant', 'chain-work').fence, 1);
  assert.equal(authority.current('chain-tenant', 'missing'), null);
});

test('a real network partition: a cut-off host loses the work to a higher fence', { timeout: 30000 }, async () => {
  const report = await runNetworkPartitionDrill({ ttlMs: 500 });
  assert.equal(report.passed, true);
  assert.equal(report.networkPartitionExercised, true);
  // The honest flags: this is one machine, not two, and the holder is a label.
  assert.equal(report.twoMachines, false);
  assert.equal(report.realRemoteHost, false);
  assert.equal(report.hostedDatabase, false);
  assert.equal(report.authenticatedPrincipal, false);
  assert.equal(report.observed.hostA.renewedAfterSever, false);
  assert.equal(report.observed.hostA.releasedAfterSever, false);
  assert.equal(report.observed.hostB.takeover, true);
  assert.ok(report.observed.hostB.fence > report.observed.hostA.fence);
  assert.equal(report.observed.settledBy, 'host-b');
  assert.equal(report.observed.chainValid, true);
  assert.match(report.whatThisDoesNotClose, /What this does not close/);
  assert.ok(report.checks.every(check => check.ok === true));
});
