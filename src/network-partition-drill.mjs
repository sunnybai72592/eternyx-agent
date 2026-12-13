import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createPartitionLeaseServer } from './partition-lease-server.mjs';
import { createPartitionProxy } from './partition-proxy.mjs';

// The network-partition failover drill.
//
// Every other failover in this repository was two callers on one machine or
// two connections to one database. That proves the contract and it does not
// prove what happens when the link between a host and the authority is gone.
//
// This drill cuts a real link:
//
//   * an authority listens on its own TCP port;
//   * two hosts are separate operating system processes, and each reaches the
//     authority through its own TCP proxy, so its traffic is real bytes on a
//     real socket;
//   * host A acquires the work under fence 1 and the proxy A link is cut, so
//     host A can no longer renew or release — it gets a real connection
//     failure, not an injected one;
//   * the lease expires while host A is cut off, which is the only safe
//     reading of a host that cannot be reached;
//   * host B, on its own still-connected link, takes the work over under a
//     strictly higher fence;
//   * proxy A is restored, and host A is still refused: its fence is stale
//     and its settlement is fenced out, so the partition did not let two
//     hosts run the same work;
//   * host B settles, and the authority's hash chain over the whole sequence
//     verifies.
//
// What this does not close: the authority is one process on one machine, so
// "another network" is loopback and not a real network; the holder is a label
// the caller supplies and not an authenticated principal; the clock is one
// clock, so clock skew between hosts is not exercised; the proxy models a
// clean cut and not packet loss, a half-open link or a partition that hangs;
// and a partition longer than the lease is indistinguishable from a dead
// host, so a slow host loses its work by design.
export async function runNetworkPartitionDrill({ ttlMs = 700, settleOutput = 'settled by host-b' } = {}) {
  const checks = [];
  const record = (name, ok, detail) => { checks.push({ name, ok, detail }); if (!ok) throw Error('NETWORK_PARTITION_DRILL_FAILED:' + name + ':' + JSON.stringify(detail)); };
  const hostModule = fileURLToPath(new URL('./partition-host.mjs', import.meta.url));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const authority = createPartitionLeaseServer({ defaultTtlMs: ttlMs });
  const port = await authority.listen();
  const proxyA = createPartitionProxy({ targetPort: port });
  const proxyB = createPartitionProxy({ targetPort: port });
  const proxyAPort = await proxyA.listen();
  const proxyBPort = await proxyB.listen();

  const hostA = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', hostModule, `http://127.0.0.1:${proxyAPort}`], { stdio: ['pipe', 'pipe', 'inherit'] });
  const hostB = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', hostModule, `http://127.0.0.1:${proxyBPort}`], { stdio: ['pipe', 'pipe', 'inherit'] });
  const hostAReader = createInterface({ input: hostA.stdout });
  const hostBReader = createInterface({ input: hostB.stdout });
  const hostAQueue = [];
  const hostBQueue = [];
  hostAReader.on('line', line => hostAQueue.shift()?.(JSON.parse(line)));
  hostBReader.on('line', line => hostBQueue.shift()?.(JSON.parse(line)));
  let nextId = 1;
  const send = (host, queue, message) => new Promise(resolve => {
    queue.push(resolve);
    host.stdin.write(JSON.stringify({ id: nextId++, ...message }) + '\n');
  });

  const tenant = 'drill-tenant';
  const work = 'partition-work-1';

  try {
    // Host A reaches the authority and takes the work under fence 1.
    const acquired = await send(hostA, hostAQueue, { op: 'acquire', tenant, work, holder: 'host-a', ttlMs });
    record('host-a-acquired-through-a-real-socket', acquired.ok === true && acquired.body.fence === 1 && acquired.body.holder === 'host-a', acquired);
    const fenceA = acquired.body.fence;

    // Cut the link to host A. It now cannot reach the authority at all.
    proxyA.sever();
    record('the-link-to-host-a-is-severed', proxyA.severed === true, { severed: proxyA.severed });

    // Host A tries to renew and gets a real connection failure, not a mock.
    const severedRenew = await send(hostA, hostAQueue, { op: 'renew', tenant, work, holder: 'host-a', fence: fenceA, ttlMs });
    record('a-cut-off-host-cannot-renew', severedRenew.ok === false && severedRenew.error === 'CONNECTION_FAILED', severedRenew);

    // Host A tries to release and cannot, so it cannot hand the work back.
    const severedRelease = await send(hostA, hostAQueue, { op: 'release', tenant, work, holder: 'host-a', fence: fenceA });
    record('a-cut-off-host-cannot-release', severedRelease.ok === false && severedRelease.error === 'CONNECTION_FAILED', severedRelease);

    // Wait for the lease to expire while host A is cut off.
    await sleep(ttlMs + 120);

    // Host B, still connected, takes the work over under a higher fence.
    const takenOver = await send(hostB, hostBQueue, { op: 'acquire', tenant, work, holder: 'host-b', ttlMs: ttlMs * 4 });
    record('host-b-takes-over-under-a-higher-fence', takenOver.ok === true && takenOver.body.takeover === true && takenOver.body.fence > fenceA && takenOver.body.previousHolder === 'host-a', takenOver);
    const fenceB = takenOver.body.fence;

    // Restore host A's link. The partition is over, but the fence it held is
    // dead, so it still cannot act on the work.
    proxyA.restore();
    const restoredRenew = await send(hostA, hostAQueue, { op: 'renew', tenant, work, holder: 'host-a', fence: fenceA, ttlMs });
    record('a-restored-host-cannot-renew-a-dead-fence', restoredRenew.ok === false && restoredRenew.status === 409 && restoredRenew.body.error === 'FENCE_STALE', restoredRenew);

    const staleSettle = await send(hostA, hostAQueue, { op: 'settle', tenant, work, holder: 'host-a', fence: fenceA, output: 'stale result' });
    record('a-restored-host-cannot-settle-a-dead-fence', staleSettle.ok === false && staleSettle.status === 409 && staleSettle.body.error === 'FENCE_STALE', staleSettle);

    // Host B settles the work, in its own process and under its own fence.
    const settled = await send(hostB, hostBQueue, { op: 'settle', tenant, work, holder: 'host-b', fence: fenceB, output: settleOutput });
    record('host-b-settles-under-its-own-fence', settled.ok === true && settled.body.state === 'settled' && settled.body.result === settleOutput, settled);

    // The work ends settled once, by host B, and the whole chain verifies.
    const state = await send(hostB, hostBQueue, { op: 'state', tenant, work });
    record('the-work-is-settled-once', state.ok === true && state.body.lease.state === 'settled' && state.body.lease.holder === 'host-b', state);

    const verification = authority.authority.verify();
    record('the-authority-chain-verifies', verification.valid === true && verification.entries >= 5, verification);

    const kinds = authority.authority.events().map(e => e.kind);
    record('the-partition-is-in-the-record', kinds.includes('lease.taken-over') && kinds.includes('lease.refused') && kinds.includes('lease.settled'), kinds);

    return {
      schema: 'eternyx-network-partition-drill-v1',
      passed: true,
      observed: {
        hostA: { fence: fenceA, renewedAfterSever: severedRenew.ok, releasedAfterSever: severedRelease.ok },
        hostB: { fence: fenceB, takeover: true },
        settledBy: 'host-b',
        partitionSevered: true,
        chainValid: verification.valid === true,
        chainEntries: verification.entries,
        eventKinds: kinds
      },
      checks,
      networkPartitionExercised: true,
      twoMachines: false,
      realRemoteHost: false,
      hostedDatabase: false,
      authenticatedPrincipal: false,
      whatThisDoesNotClose: 'What this does not close: the authority is one process on one machine, so "another network" is loopback and not a real network; the holder is a label the caller supplies and not an authenticated principal; the clock is one clock, so clock skew between hosts is not exercised; the proxy models a clean cut and not packet loss, a half-open link or a partition that hangs; and a partition longer than the lease is indistinguishable from a dead host, so a slow host loses its work by design.'
    };
  } finally {
    hostA.stdin.end();
    hostB.stdin.end();
    hostA.kill('SIGKILL');
    hostB.kill('SIGKILL');
    hostAReader.close();
    hostBReader.close();
    await proxyA.close();
    await proxyB.close();
    await authority.close();
  }
}
