import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExternalBusinessAcceptance, acceptExternalBusinessMissionEndToEnd, DECLARED_ORIGIN, CREDENTIAL_ID } from '../src/external-business-acceptance.mjs';
import { isExternalActionReceipt } from '../src/external-action.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'eternyx-external-business-test-'));

test('the external business acceptance passes every stage', async t => {
  const root = dir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const acceptance = await runExternalBusinessAcceptance({ dir: root });
  const failed = acceptance.stages.filter(stage => stage.state !== 'passed');
  assert.deepEqual(failed.map(stage => ({ id: stage.id, detail: stage.detail })), []);
  assert.equal(acceptance.passed, true);
  assert.equal(acceptance.stages.length, 12);
});

test('the report names the action, the verdict and the drift control', async t => {
  const root = dir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const acceptance = await runExternalBusinessAcceptance({ dir: root });
  const evidence = acceptance.evidence;
  assert.equal(evidence.externalActions, true);
  assert.equal(evidence.networkUsed, false);
  assert.equal(evidence.hostedVerified, false);
  assert.equal(evidence.modelCalls, 0);
  assert.equal(evidence.verdict.state, 'verified');
  assert.equal(evidence.verdict.met, 4);
  assert.equal(evidence.verdict.notMet, 0);
  assert.equal(evidence.driftControl.state, 'not_verified');
  assert.equal(evidence.driftControl.reason, 'CRITERION_NOT_MET');
  assert.equal(evidence.declaredOrigin.id, DECLARED_ORIGIN.id);
  assert.deepEqual(evidence.declaredOrigin.paths, ['/ledger']);
  assert.deepEqual(evidence.declaredOrigin.methods, ['POST']);
  assert.equal(evidence.action.originId, DECLARED_ORIGIN.id);
  assert.equal(evidence.action.credentialId, CREDENTIAL_ID);
  assert.match(evidence.action.idempotencyKey, /^[0-9a-f]{64}$/);
  assert.match(evidence.action.responseHash, /^[0-9a-f]{64}$/);
  assert.match(evidence.action.resultHash, /^[0-9a-f]{64}$/);
  assert.equal(evidence.action.status, 200);
});

test('the credential never appears in the report', async t => {
  const root = dir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const acceptance = await runExternalBusinessAcceptance({ dir: root });
  const serialised = JSON.stringify(acceptance);
  assert.equal(serialised.includes('fixture-ledger-publisher-key-value'), false);
  assert.equal(serialised.includes('Bearer'), false);
});

test('the receipt the acceptance produced is an external action receipt', async t => {
  const root = dir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const acceptance = await runExternalBusinessAcceptance({ dir: root });
  const published = acceptance.stages.find(stage => stage.id === 'the-verified-outcome-is-published-to-the-declared-origin');
  assert.equal(published.state, 'passed');
  assert.match(published.detail.idempotencyKey, /^[0-9a-f]{64}$/);
  assert.equal(isExternalActionReceipt({ schema: 'eternyx-external-action-receipt-v1', externalActions: true }), false);
});

test('the operator entry point returns a passed report', async t => {
  const root = dir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const report = await acceptExternalBusinessMissionEndToEnd({ dir: root });
  assert.equal(report.state, 'passed');
  assert.equal(report.externalActions, true);
  assert.equal(report.networkUsed, false);
  assert.equal(report.hostedVerified, false);
  assert.equal(report.acceptance.passed, true);
});

test('the acceptance refuses a directory that is not a directory', async () => {
  await assert.rejects(() => runExternalBusinessAcceptance({ dir: '' }), /INVALID_ACCEPTANCE_DIR/);
});
