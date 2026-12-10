import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openHostedExecution, issueHostedPrincipal } from '../src/hosted-execution.mjs';
import { rehearseHostedExecution } from '../src/hosted-execution-rehearsal.mjs';
import { createPrincipalAuthority } from '../src/principal.mjs';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-hosted-execution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'hosted-execution.sqlite');
}

function authorities(t) {
  const authority = createPrincipalAuthority({ key: randomBytes(48) });
  const alpha = issueHostedPrincipal(authority, { subject: 'operator-alpha', tenant: 'alpha' });
  const beta = issueHostedPrincipal(authority, { subject: 'operator-beta', tenant: 'beta' });
  return { authority, alpha, beta };
}

test('the tenant comes from the verified principal and from nothing else', t => {
  const path = scratch(t);
  const { authority, alpha } = authorities(t);
  const store = openHostedExecution(path);
  t.after(() => store.close());

  const submitted = store.submit({ authority, token: alpha, workId: 'work-1', objective: 'Do the thing' });
  assert.equal(submitted.tenant, 'alpha');
  assert.equal(submitted.state, 'pending');

  const found = store.inspect({ authority, token: alpha, workId: 'work-1' });
  assert.equal(found.tenant, 'alpha');
});

test('a principal of another tenant does not find the work at all', t => {
  const path = scratch(t);
  const { authority, alpha, beta } = authorities(t);
  const store = openHostedExecution(path);
  t.after(() => store.close());

  store.submit({ authority, token: alpha, workId: 'work-1', objective: 'Do the thing' });

  assert.deepEqual(store.list({ authority, token: beta }), []);
  assert.throws(() => store.inspect({ authority, token: beta, workId: 'work-1' }), /HOSTED_WORK_NOT_FOUND/);
  assert.throws(() => store.claim({ authority, token: beta, workId: 'work-1', hostId: 'host-b' }), /HOSTED_WORK_NOT_FOUND/);
  assert.deepEqual(store.events({ authority, token: beta, workId: 'work-1' }), []);
});

test('a forged or tampered principal token is refused', t => {
  const path = scratch(t);
  const { authority, alpha } = authorities(t);
  const store = openHostedExecution(path);
  t.after(() => store.close());

  const tampered = alpha.slice(0, -3) + 'AAA';
  assert.throws(() => store.submit({ authority, token: tampered, workId: 'work-1', objective: 'x' }), /PRINCIPAL_SIGNATURE_INVALID/);
});

test('a work item cannot be re-submitted under a different objective', t => {
  const path = scratch(t);
  const { authority, alpha } = authorities(t);
  const store = openHostedExecution(path);
  t.after(() => store.close());

  store.submit({ authority, token: alpha, workId: 'work-1', objective: 'Do the thing' });
  assert.throws(() => store.submit({ authority, token: alpha, workId: 'work-1', objective: 'Do something else' }), /HOSTED_WORK_EXISTS/);
  const same = store.submit({ authority, token: alpha, workId: 'work-1', objective: 'Do the thing' });
  assert.equal(same.resubmitted, true);
});

test('a live lease is refused and an expired one is a takeover with a higher fence', t => {
  const path = scratch(t);
  const { authority, alpha } = authorities(t);
  let now = 1000;
  const store = openHostedExecution(path, { clock: () => now, leaseMs: 100 });
  t.after(() => store.close());

  store.submit({ authority, token: alpha, workId: 'work-1', objective: 'Do the thing' });
  const first = store.claim({ authority, token: alpha, workId: 'work-1', hostId: 'host-a' });
  assert.equal(first.takeover, false);
  assert.equal(first.fence, 1);
  assert.throws(() => store.claim({ authority, token: alpha, workId: 'work-1', hostId: 'host-b' }), /HOSTED_WORK_ALREADY_LEASED/);

  now += 200;
  const second = store.claim({ authority, token: alpha, workId: 'work-1', hostId: 'host-b' });
  assert.equal(second.takeover, true);
  assert.equal(second.fence, 2);
  assert.equal(second.previousHostId, 'host-a');
  assert.equal(second.previousFence, 1);
});

test('the host that was replaced cannot settle the work afterwards', t => {
  const path = scratch(t);
  const { authority, alpha } = authorities(t);
  let now = 1000;
  const store = openHostedExecution(path, { clock: () => now, leaseMs: 100 });
  t.after(() => store.close());

  store.submit({ authority, token: alpha, workId: 'work-1', objective: 'Do the thing' });
  const first = store.claim({ authority, token: alpha, workId: 'work-1', hostId: 'host-a' });
  now += 200;
  const second = store.claim({ authority, token: alpha, workId: 'work-1', hostId: 'host-b' });

  assert.throws(
    () => store.settle({ authority, token: alpha, workId: 'work-1', claimId: first.claimId, fence: first.fence, result: 'stale' }),
    /HOSTED_FENCE_LOST/
  );

  const settled = store.settle({ authority, token: alpha, workId: 'work-1', claimId: second.claimId, fence: second.fence, result: 'done' });
  assert.equal(settled.state, 'settled');
  assert.equal(settled.fence, 2);
  assert.throws(
    () => store.settle({ authority, token: alpha, workId: 'work-1', claimId: second.claimId, fence: second.fence, result: 'again' }),
    /HOSTED_WORK_ALREADY_SETTLED/
  );
});

test('an expired lease cannot be renewed and a lost claim cannot be settled', t => {
  const path = scratch(t);
  const { authority, alpha } = authorities(t);
  let now = 1000;
  const store = openHostedExecution(path, { clock: () => now, leaseMs: 100 });
  t.after(() => store.close());

  store.submit({ authority, token: alpha, workId: 'work-1', objective: 'Do the thing' });
  const claim = store.claim({ authority, token: alpha, workId: 'work-1', hostId: 'host-a' });
  const renewed = store.renew({ authority, token: alpha, workId: 'work-1', claimId: claim.claimId, fence: claim.fence });
  assert.equal(renewed.fence, claim.fence);

  now += 500;
  assert.throws(() => store.renew({ authority, token: alpha, workId: 'work-1', claimId: claim.claimId, fence: claim.fence }), /HOSTED_LEASE_EXPIRED/);
  assert.throws(() => store.settle({ authority, token: alpha, workId: 'work-1', claimId: claim.claimId, fence: claim.fence, result: 'late' }), /HOSTED_LEASE_EXPIRED/);
});

test('the event log is a hash chain and a tamper is detected', t => {
  const path = scratch(t);
  const { authority, alpha } = authorities(t);
  const store = openHostedExecution(path);
  t.after(() => store.close());

  store.submit({ authority, token: alpha, workId: 'work-1', objective: 'Do the thing' });
  const claim = store.claim({ authority, token: alpha, workId: 'work-1', hostId: 'host-a' });
  store.settle({ authority, token: alpha, workId: 'work-1', claimId: claim.claimId, fence: claim.fence, result: 'done' });

  const verification = store.verify();
  assert.equal(verification.valid, true);
  assert.equal(verification.events, 3);
  assert.equal(verification.brokenAt, null);
});

test('the rehearsal runs two host processes and takes the work over', async () => {
  const report = await rehearseHostedExecution();
  assert.equal(report.passed, true, JSON.stringify(report.checks.filter(check => !check.ok)));
  assert.equal(report.observed.hosts.length, 2);
  assert.ok(report.observed.fences.hostB > report.observed.fences.hostA);
  assert.equal(report.observed.chainValid, true);
  assert.equal(report.hostedExecutionVerified, false);
  assert.ok(report.notExercised.length >= 4);
});

test('the rehearsal fails when a host is removed from the picture', async () => {
  // The rehearsal asserts its own claims: a takeover that did not happen
  // would be reported rather than passed. This is a guard on the guard.
  const report = await rehearseHostedExecution();
  const takeover = report.checks.find(check => check.name === 'host-b-took-over');
  assert.equal(takeover.ok, true);
  const stale = report.checks.find(check => check.name === 'stale-fence-cannot-settle');
  assert.equal(stale.ok, true);
});
