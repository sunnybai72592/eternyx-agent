import test from 'node:test';
import assert from 'node:assert/strict';
import { runMandatePartitionDrill } from '../src/mandate-partition-drill.mjs';

test('a severed mandate host loses its slot to a higher fence and is refused after restore', { timeout: 60000 }, async () => {
  const report = await runMandatePartitionDrill({ ttlMs: 1000 });

  assert.equal(report.passed, true);
  assert.equal(report.mandateNetworkPartitionExercised, true);
  assert.equal(report.duplicateActionPreventedAcrossHosts, true);

  // Two host processes reached one authority through two proxies that really
  // carried bytes and really got cut.
  assert.equal(report.observed.twoHostProcesses, true);
  assert.equal(report.observed.twoProxies, true);
  assert.equal(report.observed.sharedSupervisor, true);

  // The cut-off host could not act, and the takeover was a higher fence.
  assert.equal(report.observed.exclusion.hostA.releasedAfterSever, false);
  assert.equal(report.observed.exclusion.hostA.reservedAfterSever, false);
  assert.equal(report.observed.exclusion.hostB.takeover, true);
  assert.ok(report.observed.exclusion.hostB.fence > report.observed.exclusion.hostA.fence);
  assert.equal(report.observed.exclusion.hostB.cycleOutcome, 'completed');
  assert.equal(report.observed.exclusion.chainValid, true);

  // The duplicate-action rule held across two live hosts holding two slots.
  assert.equal(report.observed.duplicateAction.duplicateRefused, true);
  assert.equal(report.observed.duplicateAction.actions, 1);
  assert.equal(report.observed.duplicateAction.chainValid, true);

  // The honest flags are asserted, not just documented.
  assert.equal(report.twoMachines, false);
  assert.equal(report.realRemoteHost, false);
  assert.equal(report.hostedDatabase, false);
  assert.equal(report.authenticatedPrincipal, true);
  assert.equal(report.authorityAuthenticated, true);
  assert.equal(report.transportEncrypted, false);
  assert.equal(report.clientVerifiesAuthority, true);
  assert.equal(report.observed.authentication.required, true);
  assert.equal(report.observed.authentication.rejectedWithoutToken, true);
  assert.equal(report.observed.authentication.rejectedCrossHost, true);
  assert.equal(report.observed.authentication.rejectedWithoutCapability, true);
  assert.equal(report.observed.authentication.authorityResponseSigned, true);
  assert.equal(report.observed.authentication.rogueAuthorityRefused, true);
  assert.match(report.whatThisDoesNotClose, /What this does not close/);
  assert.ok(report.checks.length >= 12);
  assert.ok(report.checks.every(check => check.ok === true), JSON.stringify(report.checks.filter(c => !c.ok)));
});