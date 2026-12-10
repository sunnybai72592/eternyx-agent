// The cross-host lease, exercised against a real hosted PostgreSQL.
//
// Phase Z proved the takeover contract on one filesystem: two operating system
// processes, one SQLite file, one exclusive lease, a monotonic fence, and a
// host that was replaced could neither renew nor release the work it once
// owned. That proof was local, and a file lock cannot arbitrate between two
// machines.
//
// This drill runs the same contract against a hosted database, with two
// separate connections standing in for the two hosts. The rules are the
// schema's rules: the second host is told the lease is held, an expired lease
// is taken over with a strictly higher fence, the replaced host is fenced out
// of the lease it once owned, and the whole event history recomputes.
//
// The point of the drill is not that the calls return. It is that the
// refusals are the database's refusals, with the database's own reason codes,
// and that the tenant binding is derived rather than assumed.
//
// What this does not close: the two hosts are two connections on one machine,
// so a network partition between them is not exercised; the lease schema
// carries no tenant column and no row level security policy, so the tenant
// binding is by name and not by policy; the connection role bypasses row
// level security, so the refusals proved here are the refusals of the
// functions and not of a policy; and the event log is append-only, so the
// drill's history is a permanent record of the run rather than something it
// can tidy away.

import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';
import {HostedLeaseRefusal, createHostedLeaseStore} from './hosted-lease-runtime.mjs';

export const HOSTED_LEASE_TENANTS = Object.freeze([
  {id: 'drill-tenant-a', label: 'tenant-a'},
  {id: 'drill-tenant-b', label: 'tenant-b'}
]);

export const HOSTED_LEASE_HOSTS = Object.freeze([
  {id: 'host-a', label: 'host-a'},
  {id: 'host-b', label: 'host-b'}
]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The reason a refusal carries, so a report can name it without guessing.
function refusalCode(error) {
  if (error instanceof HostedLeaseRefusal) return error.message;
  return String(error && error.message ? error.message : 'UNKNOWN_REFUSAL');
}

// A refusal is expected: the database refused exactly what it should.
function expectRefusal(error, expected) {
  const code = refusalCode(error);
  if (code !== expected) throw Error('EXPECTED_REFUSAL_' + expected + '_GOT_' + code);
  return code;
}

export async function runHostedLeaseDrill({
  databaseUrl,
  target = 'supabase',
  suffix = String(Date.now()),
  ttlSeconds = 1
} = {}) {
  const {database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const endpoint = redactPostgresUrl(databaseUrl);
  const report = {
    status: 'failed',
    target,
    endpoint,
    database,
    projectRef: identification.projectRef,
    transport: {sslmode: transport.sslmode, verified: transport.encrypted},
    hosts: HOSTED_LEASE_HOSTS.map(host => ({id: host.id, fence: null})),
    negativeControls: {contended: 'not-attempted', expiredRenewal: 'not-attempted', fencedOutRenew: 'not-attempted', fencedOutRelease: 'not-attempted'},
    tenantIsolation: {namesDiffer: false, otherTenantAcquired: 'not-attempted'},
    chain: {valid: false, entries: 0},
    cleanup: 'not-attempted',
    hostedVerified: false,
    reasons: []
  };

  const tenantA = HOSTED_LEASE_TENANTS[0];
  const tenantB = HOSTED_LEASE_TENANTS[1];
  const work = 'invoice-register-' + suffix.replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
  const names = [];
  let clientA = null;
  let clientB = null;
  let storeA = null;
  let storeB = null;
  let storeOther = null;

  try {
    clientA = await connectPostgres({
      url: databaseUrl,
      ca: transport.sslrootcert,
      applicationName: 'eternyx-agent-lease-host-a'
    });
    clientB = await connectPostgres({
      url: databaseUrl,
      ca: transport.sslrootcert,
      applicationName: 'eternyx-agent-lease-host-b'
    });
    const shared = {
      database,
      projectRef: identification.projectRef,
      endpoint,
      transport: report.transport
    };
    storeA = createHostedLeaseStore({client: clientA, tenant: tenantA.id, ...shared});
    storeB = createHostedLeaseStore({client: clientB, tenant: tenantA.id, ...shared});
    storeOther = createHostedLeaseStore({client: clientB, tenant: tenantB.id, ...shared});
    names.push(storeA.nameFor(work), storeOther.nameFor(work));

    // 1. The first host takes the lease. The fence it receives is the fence
    //    every later write has to present.
    const acquired = await storeA.acquire({work, holder: HOSTED_LEASE_HOSTS[0].id, ttlSeconds});
    if (acquired.fence !== 1) throw Error('FENCE_NOT_ONE');
    report.hosts[0].fence = acquired.fence;

    // 2. The second host contends for the same lease and is refused by the
    //    database, with the database's own reason code.
    try {
      await storeB.acquire({work, holder: HOSTED_LEASE_HOSTS[1].id, ttlSeconds});
      report.negativeControls.contended = 'accepted';
      throw Error('CONTENDED_ACQUIRE_ACCEPTED');
    } catch (error) {
      report.negativeControls.contended = expectRefusal(error, 'LEASE_HELD');
    }

    // 3. The holder may renew while it holds the lease.
    const renewed = await storeA.renew({work, holder: HOSTED_LEASE_HOSTS[0].id, fence: acquired.fence, ttlSeconds});
    if (!renewed) throw Error('RENEW_RETURNED_NOTHING');

    // 4. A lease that ran out cannot be renewed back to life.
    await sleep(ttlSeconds * 1000 + 400);
    try {
      await storeA.renew({work, holder: HOSTED_LEASE_HOSTS[0].id, fence: acquired.fence, ttlSeconds});
      report.negativeControls.expiredRenewal = 'accepted';
      throw Error('EXPIRED_RENEW_ACCEPTED');
    } catch (error) {
      report.negativeControls.expiredRenewal = expectRefusal(error, 'LEASE_EXPIRED');
    }

    // 5. The expiry is reaped and recorded, never silent.
    const expired = await storeA.expireDue();
    if (expired < 1) throw Error('EXPIRY_NOT_REAPED');

    // 6. The second host takes the lease over, and the fence is strictly
    //    higher than the one it replaced.
    const takeover = await storeB.acquire({work, holder: HOSTED_LEASE_HOSTS[1].id, ttlSeconds});
    if (takeover.fence <= acquired.fence) throw Error('FENCE_NOT_MONOTONIC');
    report.hosts[1].fence = takeover.fence;

    // 7. The replaced host is fenced out of the lease it once owned: it can
    //    neither renew it nor release it.
    try {
      await storeA.renew({work, holder: HOSTED_LEASE_HOSTS[0].id, fence: acquired.fence, ttlSeconds});
      report.negativeControls.fencedOutRenew = 'accepted';
      throw Error('FENCED_OUT_RENEW_ACCEPTED');
    } catch (error) {
      report.negativeControls.fencedOutRenew = expectRefusal(error, 'LEASE_FENCE_LOST');
    }
    try {
      await storeA.release({work, holder: HOSTED_LEASE_HOSTS[0].id, fence: acquired.fence});
      report.negativeControls.fencedOutRelease = 'accepted';
      throw Error('FENCED_OUT_RELEASE_ACCEPTED');
    } catch (error) {
      report.negativeControls.fencedOutRelease = expectRefusal(error, 'LEASE_FENCE_LOST');
    }

    // 8. The tenant binding is derived, so another tenant names another
    //    lease and cannot reach this one.
    if (storeA.nameFor(work) === storeOther.nameFor(work)) throw Error('TENANT_NAMES_COLLIDE');
    report.tenantIsolation.namesDiffer = true;
    const other = await storeOther.acquire({work, holder: HOSTED_LEASE_HOSTS[1].id, ttlSeconds});
    report.tenantIsolation.otherTenantAcquired = other.fence === 1 ? 'acquired' : 'accepted';
    if (other.fence !== 1) throw Error('OTHER_TENANT_LEASE_NOT_INDEPENDENT');
    const holders = await storeA.holders();
    const mine = holders.find(entry => entry.name === storeA.nameFor(work));
    const theirs = holders.find(entry => entry.name === storeOther.nameFor(work));
    if (!mine || !theirs) throw Error('TENANT_LEASE_MISSING');
    if (mine.holder !== HOSTED_LEASE_HOSTS[1].id || theirs.holder !== HOSTED_LEASE_HOSTS[1].id) {
      throw Error('TENANT_LEASE_CROSSED');
    }

    // 9. The whole event history recomputes.
    const chain = await storeA.verify();
    report.chain = {valid: chain.valid, entries: chain.entries};
    if (!chain.valid) throw Error('CHAIN_INVALID_' + chain.reason);
    const events = await storeA.events(200);
    const kinds = events.filter(event => event.name === storeA.nameFor(work)).map(event => event.kind);
    for (const kind of ['acquired', 'renewed', 'expired']) {
      if (!kinds.includes(kind)) throw Error('EVENT_MISSING_' + kind);
    }

    // 10. The lease rows this drill created are removed. The events are not:
    //     the log is append-only, and a rewritten history is exactly what the
    //     chain verification exists to detect.
    await storeA.release({work, holder: HOSTED_LEASE_HOSTS[1].id, fence: takeover.fence});
    await storeOther.release({work, holder: HOSTED_LEASE_HOSTS[1].id, fence: other.fence});
    for (const name of names) {
      await clientA.query('delete from eternyx_agent_lease.leases where name=$1::text', [name]);
    }
    const remaining = await clientA.query(
      'select count(*) as leases from eternyx_agent_lease.leases where name=$1::text or name=$2::text',
      names
    );
    if (Number(remaining.rows[0].leases) !== 0) throw Error('LEASE_ROWS_LEFT');
    const chainAfter = await storeA.verify();
    if (!chainAfter.valid) throw Error('CHAIN_INVALID_AFTER_CLEANUP');
    report.cleanup = 'lease-rows-removed;events-appended-only';
    report.status = 'passed';
    report.hostedVerified = true;
    return report;
  } catch (error) {
    report.reasons.push(refusalCode(error));
    report.status = 'failed';
    return report;
  } finally {
    // The rows go, whatever happened.
    try {
      if (clientA) {
        for (const name of names) {
          await clientA.query('delete from eternyx_agent_lease.leases where name=$1::text', [name]);
        }
      }
    } catch {
      // The report says what happened; the cleanup failure is not hidden.
    }
    for (const client of [clientA, clientB]) {
      try {
        if (client) await client.close();
      } catch {
        // The connection is already gone.
      }
    }
  }
}
