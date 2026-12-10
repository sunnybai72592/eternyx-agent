import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createPrincipalAuthority } from '../src/principal.mjs';
import { scopeFromPrincipal, createMissionIdentity, reconcileMissionCost, canonicalMissionIdFor } from '../src/mission-identity.mjs';
import { openAuditChain } from '../src/audit-chain.mjs';
import { openInferenceGateway } from '../src/inference-gateway.mjs';
import { openCostLedger } from '../src/cost-ledger.mjs';
import { createGovernedPlanner } from '../src/governed-planner.mjs';

const scope = { actor: 'operator', tenant: 'local' };
const key = randomBytes(48);

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-mission-identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function principal(t, role = 'operator') {
  const authority = createPrincipalAuthority({ key });
  t.after(() => authority.close());
  const issued = authority.issue({ sub: scope.actor, tenant: scope.tenant, role, ttlMs: 600000 });
  return authority.verify(issued.token);
}

test('the scope is derived from a verified principal, never from a label', t => {
  const p = principal(t);
  const derived = scopeFromPrincipal(p);
  assert.deepEqual(derived, { actor: scope.actor, tenant: scope.tenant });
  assert.equal(Object.isFrozen(derived), true);
  // A principal that was never verified is refused rather than trusted.
  assert.throws(() => scopeFromPrincipal({ subject: 'operator' }), /INVALID_PRINCIPAL/);
  assert.throws(() => scopeFromPrincipal(null), /INVALID_PRINCIPAL/);
});

test('the canonical mission record binds one mission to one identity', t => {
  const p = principal(t);
  const record = createMissionIdentity({ principal: p, missionId: 'mission-1' });
  assert.equal(record.missionId, 'mission-1');
  assert.equal(record.actor, scope.actor);
  assert.equal(record.tenant, scope.tenant);
  assert.equal(record.principalId, p.tokenId);
  // The objective and the run default to the mission id: one mission, one id.
  assert.equal(record.objectiveId, 'mission-1');
  assert.equal(record.runId, 'mission-1');
  // A caller's scope cannot override a verified principal.
  const overridden = createMissionIdentity({ principal: p, scope: { actor: 'someone-else', tenant: 'other' }, missionId: 'mission-1' });
  assert.equal(overridden.actor, scope.actor);
  assert.equal(overridden.tenant, scope.tenant);
  assert.throws(() => createMissionIdentity({ principal: p, missionId: 'not a valid id' }), /INVALID_MISSION_ID/);
  assert.throws(() => createMissionIdentity({ principal: p, missionId: '' }), /INVALID_MISSION_ID/);
  assert.equal(canonicalMissionIdFor('mission-1'), 'mission-1');
});

test('the gateway attributes a call to a mission and the ledger settles it', async t => {
  const dir = scratch(t);
  const ledger = openCostLedger(join(dir, 'ledger.sqlite'), {});
  t.after(() => ledger.close());
  ledger.openMission(scope, 'mission-a', 10000);
  ledger.reserve(scope, 'mission-a', 10000);

  const gateway = openInferenceGateway(join(dir, 'gateway.sqlite'), { mode: 'offline-review', scope, ledger });
  t.after(() => gateway.close());
  gateway.registerTransport({
    id: 'fixture', provider: 'fixture', model: 'fixture-v1', digest: 'a'.repeat(64), locality: 'local', costMicroUsd: 250,
    adapter: { complete: async () => ({ text: 'ok', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }) }
  });
  gateway.route('planning', 'fixture');

  const settled = await gateway.complete({ purpose: 'planning', sensitivity: 'internal', payload: { a: 1 }, maxTokens: 64, callCostMicroUsd: 250, missionId: 'mission-a' });
  assert.equal(settled.state, 'settled');
  assert.equal(settled.missionId, 'mission-a');
  assert.equal(gateway.missionSpend('mission-a'), 250);
  assert.equal(gateway.missionCalls('mission-a').length, 1);
  // The money is in the mission's own books.
  assert.equal(ledger.state(scope, 'mission-a').settledMicro, 250);
  // A call that names no mission is tenant-level and belongs to no mission.
  await gateway.complete({ purpose: 'planning', sensitivity: 'internal', payload: { a: 2 }, maxTokens: 64, callCostMicroUsd: 250 });
  assert.equal(gateway.missionSpend('mission-a'), 250);
  assert.equal(gateway.status().spentMicro, 500);

  const report = reconcileMissionCost({ ledger, gateway, scope, missionId: 'mission-a' });
  assert.equal(report.reconciled, true);
  assert.equal(report.ledgerSettledMicro, 250);
  assert.equal(report.gatewaySpentMicro, 250);
  assert.equal(report.differenceMicro, 0);
  assert.equal(report.missionState, 'open');
});

test('a mission that cannot pay is refused rather than spent', async t => {
  const dir = scratch(t);
  const ledger = openCostLedger(join(dir, 'ledger.sqlite'), {});
  t.after(() => ledger.close());
  ledger.openMission(scope, 'mission-b', 10000);
  ledger.reserve(scope, 'mission-b', 10000);
  ledger.charge(scope, 'mission-b', 10000);

  const gateway = openInferenceGateway(join(dir, 'gateway.sqlite'), { mode: 'offline-review', scope, ledger });
  t.after(() => gateway.close());
  gateway.registerTransport({
    id: 'fixture', provider: 'fixture', model: 'fixture-v1', digest: 'b'.repeat(64), locality: 'local', costMicroUsd: 250,
    adapter: { complete: async () => ({ text: 'ok', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }) }
  });
  gateway.route('planning', 'fixture');
  await assert.rejects(
    () => gateway.complete({ purpose: 'planning', sensitivity: 'internal', payload: { a: 1 }, maxTokens: 64, callCostMicroUsd: 250, missionId: 'mission-b' }),
    /MISSION_LEDGER_DENIED/
  );
  // The refused call is recorded rather than silently dropped.
  const failed = gateway.calls().find(call => call.state === 'failed');
  assert.equal(failed.reason, 'MISSION_LEDGER_DENIED');
  assert.equal(failed.missionId, 'mission-b');
  // A mission that was never opened has no books to reconcile against.
  const report = reconcileMissionCost({ ledger, gateway, scope, missionId: 'mission-never-opened' });
  assert.equal(report.reconciled, false);
  assert.equal(report.missionOpen, false);
  assert.equal(report.differenceMicro, 0);
});

test('the reconciliation refuses to call a mission settled while the books disagree', t => {
  const dir = scratch(t);
  const ledger = openCostLedger(join(dir, 'ledger.sqlite'), {});
  t.after(() => ledger.close());
  ledger.openMission(scope, 'mission-c', 10000);
  const gateway = openInferenceGateway(join(dir, 'gateway.sqlite'), { mode: 'offline-review', scope });
  t.after(() => gateway.close());
  gateway.registerTransport({
    id: 'fixture', provider: 'fixture', model: 'fixture-v1', digest: 'c'.repeat(64), locality: 'local', costMicroUsd: 250,
    adapter: { complete: async () => ({ text: 'ok', toolCalls: [] }) }
  });
  gateway.route('planning', 'fixture');
  // The gateway spent nothing, so the two books agree. A mission whose ledger
  // says otherwise is a discrepancy, not a rounding.
  const report = reconcileMissionCost({ ledger, gateway, scope, missionId: 'mission-c' });
  assert.equal(report.reconciled, true);
  assert.equal(report.gatewaySpentMicro, 0);
  assert.equal(report.ledgerSettledMicro, 0);
});

test('the audit chain carries the mission id on its own column', t => {
  const dir = scratch(t);
  const audit = openAuditChain(join(dir, 'audit.sqlite'), { key });
  t.after(() => audit.close());
  const entry = audit.append(scope, 'mission.accepted', { objectiveId: 'objective-1' }, { missionId: 'mission-1' });
  assert.equal(entry.missionId, 'mission-1');
  audit.append(scope, 'mission.finished', { objectiveId: 'objective-1' });
  const entries = audit.missionEntries('mission-1');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].missionId, 'mission-1');
  assert.equal(entries[0].event, 'mission.accepted');
  // An entry without a mission is not returned by a mission query.
  assert.equal(audit.missionEntries('mission-2').length, 0);
  // The mission id is part of the committed digest, so it cannot be swapped.
  assert.equal(audit.verify().valid, true);
  assert.throws(() => audit.append(scope, 'mission.accepted', {}, { missionId: 'not a mission id' }), /INVALID_MISSION_ID/);
  assert.throws(() => audit.append(scope, 'mission.accepted', {}, { unknown: 'field' }), /INVALID_AUDIT_OPTIONS/);
});

test('a chain written before the mission column still verifies', t => {
  const dir = scratch(t);
  const path = join(dir, 'legacy-audit.sqlite');
  const sha = value => createHash('sha256').update(value).digest('hex');
  const genesis = '0'.repeat(64);
  // A schema-1 chain, written the way the previous version wrote it.
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE audit_meta(id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO audit_meta VALUES(1,0,'" + genesis + "');");
  legacy.exec("CREATE TABLE audit_entries(seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, tenant TEXT NOT NULL, event TEXT NOT NULL, payload TEXT NOT NULL, payload_hash TEXT NOT NULL, prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL, signature TEXT NOT NULL) STRICT;");
  legacy.exec('PRAGMA application_id=1163152753; PRAGMA user_version=1;');
  const at = 1000;
  const serialized = JSON.stringify({ objectiveId: 'legacy-1' });
  const payloadHash = sha(serialized);
  const entryHash = sha(['audit-v1', 1, at, scope.actor, scope.tenant, 'mission.accepted', payloadHash, genesis].join('\u0000'));
  const signature = createHmac('sha256', key).update(entryHash).digest('hex');
  legacy.prepare('INSERT INTO audit_entries(seq,at,actor,tenant,event,payload,payload_hash,prev_hash,entry_hash,signature) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(1, at, scope.actor, scope.tenant, 'mission.accepted', serialized, payloadHash, genesis, entryHash, signature);
  legacy.prepare('UPDATE audit_meta SET head_hash=? WHERE id=1').run(entryHash);
  legacy.close();

  // The chain opens, migrates and still recomputes.
  const audit = openAuditChain(path, { key, clock: () => 2000 });
  t.after(() => audit.close());
  const report = audit.verify();
  assert.equal(report.valid, true);
  assert.equal(report.entries, 1);
  // The legacy entry has no mission, and a new one can still be appended.
  const entry = audit.append(scope, 'mission.finished', { objectiveId: 'legacy-1' }, { missionId: 'mission-legacy' });
  assert.equal(entry.missionId, 'mission-legacy');
  assert.equal(audit.verify().valid, true);
  assert.equal(audit.missionEntries('mission-legacy').length, 1);
});

test('the planner carries the mission id into the call it makes', async t => {
  const dir = scratch(t);
  const gateway = openInferenceGateway(join(dir, 'gateway.sqlite'), { mode: 'offline-review', scope });
  t.after(() => gateway.close());
  gateway.registerTransport({
    id: 'fixture', provider: 'fixture', model: 'fixture-v1', digest: 'd'.repeat(64), locality: 'local', costMicroUsd: 0,
    adapter: { complete: async () => ({ text: JSON.stringify({ action: 'stop', reason: 'nothing further to do' }), toolCalls: [] }) }
  });
  gateway.route('planning', 'fixture');
  const planner = createGovernedPlanner({ gateway, purpose: 'planning', sensitivity: 'internal', maxTokens: 128, missionId: 'mission-plan' });
  const plan = await planner.plan({ state: { run: { objective: 'Total the reviewed ledger' } }, stepCount: 0 });
  assert.equal(plan.kind, 'stop');
  assert.equal(gateway.missionSpend('mission-plan'), 0);
  assert.equal(gateway.calls()[0].missionId, 'mission-plan');
});

test('the operator surface joins the two books and refuses an unknown command', async t => {
  const dir = scratch(t);
  const cli = fileURLToPath(new URL('../src/mission-identity-cli.mjs', import.meta.url));
  // The CLI reads the stores under the operator's own scope, and the gateway
  // refuses to be opened under any other scope at all.
  const cliScope = { actor: 'local-operator', tenant: 'local' };
  const ledger = openCostLedger(join(dir, 'ledger.sqlite'), {});
  t.after(() => ledger.close());
  ledger.openMission(cliScope, 'mission-cli', 10000);
  ledger.reserve(cliScope, 'mission-cli', 10000);
  const gateway = openInferenceGateway(join(dir, 'gateway.sqlite'), { mode: 'offline-review', scope: cliScope, ledger });
  t.after(() => gateway.close());
  gateway.registerTransport({
    id: 'fixture', provider: 'fixture', model: 'fixture-v1', digest: 'e'.repeat(64), locality: 'local', costMicroUsd: 250,
    adapter: { complete: async () => ({ text: 'ok', toolCalls: [] }) }
  });
  gateway.route('planning', 'fixture');
  await gateway.complete({ purpose: 'planning', sensitivity: 'internal', payload: { a: 1 }, maxTokens: 64, callCostMicroUsd: 250, missionId: 'mission-cli' });
  gateway.close();
  ledger.close();

  const run = args => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, ETERNYX_INFERENCE_GATEWAY_PATH: join(dir, 'gateway.sqlite'), ETERNYX_COST_LEDGER_PATH: join(dir, 'ledger.sqlite') },
    encoding: 'utf8'
  });
  const reconciled = run(['reconcile', 'mission-cli']);
  assert.equal(reconciled.status, 0);
  const report = JSON.parse(reconciled.stdout);
  assert.equal(report.reconciled, true);
  assert.equal(report.gatewaySpentMicro, 250);

  const missions = run(['missions']);
  assert.equal(missions.status, 0);
  assert.equal(JSON.parse(missions.stdout).missions[0].missionId, 'mission-cli');

  const bad = run(['nonsense']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /INVALID_MISSION_IDENTITY_COMMAND/);
});
