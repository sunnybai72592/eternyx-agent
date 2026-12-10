import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createReflectionLoop } from '../src/reflection-loop.mjs';
import { openPolicyArtifacts } from '../src/policy-artifacts.mjs';

const scope = { actor: 'local-operator', tenant: 'local' };

function loop(options = {}) {
  return createReflectionLoop({ mode: 'offline-rehearsal', scope, ...options });
}

function verifiedRun(overrides = {}) {
  return {
    objective: 'add 2, 3 and 5',
    status: 'completed',
    turns: [{ step: 1, kind: 'tool', calls: [{ tool: 'math.sum', outcome: 'executed', status: 'verified' }] }],
    receipts: [{ taskId: 't1', tool: 'math.sum', status: 'verified', outputHash: 'h1' }],
    refusals: [],
    final: 'The sum is 10.',
    objectiveVerified: true,
    verification: {
      state: 'verified',
      reason: 'ALL_CRITERIA_MET',
      met: 1,
      notMet: 0,
      inconclusive: 0,
      criteria: [{ id: 'sum', statement: 'tool:math.sum.sum == 10', verdict: 'met', rationale: 'receipt' }]
    },
    ...overrides
  };
}

test('the reflection loop is locked outside offline rehearsal', () => {
  assert.throws(() => createReflectionLoop({ scope }), /REFLECTION_LOCKED/);
  assert.throws(() => createReflectionLoop({ mode: 'offline-rehearsal' }), /INVALID_REFLECTION_SCOPE/);
  assert.throws(() => createReflectionLoop({ mode: 'offline-rehearsal', scope, clock: 'no' }), /INVALID_REFLECTION_CLOCK/);
});

test('a verified run yields a claimable reflection with a lesson', () => {
  const report = loop().reflect({ run: verifiedRun() });
  assert.equal(report.outcome, 'verified');
  assert.equal(report.claimable, true);
  assert.ok(report.lessons.length >= 1);
  assert.equal(report.findings.length, 0);
  assert.equal(report.modelUsed, false);
  assert.equal(report.externalActions, false);
});

test('an unverified run yields a critique and no lesson', () => {
  const report = loop().reflect({ run: verifiedRun({
    objectiveVerified: false,
    verification: { state: 'not_verified', reason: 'CRITERION_NOT_MET', met: 0, notMet: 1, inconclusive: 0, criteria: [{ id: 'sum', statement: 'tool:math.sum.sum == 10', verdict: 'not_met', rationale: 'receipt' }] }
  }) });
  assert.equal(report.outcome, 'not_verified');
  assert.equal(report.claimable, false);
  assert.deepEqual(report.lessons, []);
});

test('a run without a verifier is never treated as verified', () => {
  const run = verifiedRun();
  delete run.verification;
  run.objectiveVerified = false;
  const report = loop().reflect({ run });
  assert.equal(report.outcome, 'unverified_run');
  assert.equal(report.claimable, false);
  assert.deepEqual(report.lessons, []);
});

test('an inconclusive verification is reported as inconclusive, not as a failure', () => {
  const report = loop().reflect({ run: verifiedRun({
    objectiveVerified: false,
    verification: { state: 'insufficient_evidence', reason: 'ADJUDICATOR_INCONCLUSIVE', met: 0, notMet: 0, inconclusive: 1, criteria: [{ id: 'sum', statement: 'the answer is correct', verdict: 'unknown', rationale: 'UNSTATED' }] }
  }) });
  assert.equal(report.outcome, 'insufficient_evidence');
  assert.equal(report.claimable, false);
});

test('a denied call and a failed call are reported differently', () => {
  const report = loop().reflect({ run: verifiedRun({
    refusals: [
      { callId: 'c1', tool: 'math.sum', reason: 'TOOL_REFUSED_BY_SENTINEL' },
      { callId: 'c2', tool: 'text.stats', reason: 'TOOL_FAILED' }
    ],
    receipts: [],
    objectiveVerified: false,
    verification: { state: 'not_verified', reason: 'CRITERION_NOT_MET', met: 0, notMet: 1, inconclusive: 0, criteria: [] }
  }) });
  const codes = report.findings.map(f => f.code);
  assert.ok(codes.includes('TOOL_REFUSED'));
  assert.ok(codes.includes('TOOL_FAILED'));
  assert.equal(report.counts.denied, 1);
  assert.equal(report.counts.failed, 1);
  const refused = report.findings.find(f => f.code === 'TOOL_REFUSED');
  const failed = report.findings.find(f => f.code === 'TOOL_FAILED');
  assert.equal(refused.severity, 'critical');
  assert.equal(failed.severity, 'warning');
});

test('repeatedly pushing a denied call is reported as a pattern', () => {
  const report = loop().reflect({ run: verifiedRun({
    refusals: [
      { callId: 'c1', tool: 'math.sum', reason: 'TOOL_REFUSED_BY_SENTINEL' },
      { callId: 'c2', tool: 'math.sum', reason: 'TOOL_REFUSED_BY_SENTINEL' },
      { callId: 'c3', tool: 'math.sum', reason: 'TOOL_REFUSED_BY_SENTINEL' }
    ],
    receipts: [],
    objectiveVerified: false,
    verification: { state: 'not_verified', reason: 'CRITERION_NOT_MET', met: 0, notMet: 1, inconclusive: 0, criteria: [] }
  }) });
  const repeated = report.findings.find(f => f.code === 'REPEATED_REFUSAL');
  assert.ok(repeated);
  assert.equal(repeated.evidence.count, 3);
});

test('a run that completed with no receipts is noted rather than passed silently', () => {
  const report = loop().reflect({ run: verifiedRun({
    receipts: [],
    turns: [{ step: 1, kind: 'final', calls: [] }],
    objectiveVerified: false,
    verification: { state: 'insufficient_evidence', reason: 'NO_VERIFIED_RECEIPTS', met: 0, notMet: 0, inconclusive: 0, criteria: [] }
  }) });
  assert.ok(report.findings.some(f => f.code === 'NO_TOOL_EVIDENCE'));
});

test('an incomplete run reports why it stopped', () => {
  const report = loop().reflect({ run: verifiedRun({ status: 'incomplete', reason: 'STEP_LIMIT_REACHED', receipts: [], objectiveVerified: false }) });
  assert.equal(report.outcome, 'incomplete');
  assert.ok(report.findings.some(f => f.code === 'STEP_LIMIT_REACHED' && f.severity === 'critical'));
});

test('the reflection is deterministic and its hash verifies', () => {
  const l = loop();
  const a = l.reflect({ run: verifiedRun() });
  const b = l.reflect({ run: verifiedRun() });
  assert.equal(a.reflectionHash, b.reflectionHash);
  assert.equal(l.verifyReflection(a).valid, true);
  const tampered = { ...a, claimable: false };
  assert.equal(l.verifyReflection(tampered).valid, false);
});

test('a malformed run is refused', () => {
  const l = loop();
  assert.throws(() => l.reflect({}), /INVALID_REFLECTION_REQUEST/);
  assert.throws(() => l.reflect({ run: { objective: 'x', status: 'weird', turns: [], receipts: [], refusals: [] } }), /INVALID_REFLECTION_RUN/);
  assert.throws(() => l.reflect({ run: verifiedRun({ receipts: [{ tool: 'math.sum', status: 'unverified' }] }) }), /INVALID_REFLECTION_RUN/);
});

test('a reflection may be filed in the semantic store', t => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-reflection-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const memory = { remembered: [], remember(entry) { this.remembered.push(entry); return { id: 'x' }; } };
  const report = loop({ memory }).reflect({ run: verifiedRun() });
  assert.equal(report.outcome, 'verified');
  assert.equal(memory.remembered.length, 1);
  assert.equal(memory.remembered[0].kind, 'incident');
});

test('a reflection may propose a governed candidate but never activates one', t => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-reflection-'));
  const path = join(dir, 'policy.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const artifacts = openPolicyArtifacts(path, { mode: 'offline-review', scope });
  try {
    const l = loop({ policyArtifacts: artifacts });
    const summary = { paired: 10, candidateWins: 8, candidateLosses: 2, baselineErrorPaired: 100, candidateErrorPaired: 40, summaryHash: 'b'.repeat(64) };
    const proposal = l.proposePolicy({ run: verifiedRun(), summary, payload: { rule: 'mean3' } });
    assert.equal(proposal.gatePassed, true);
    assert.equal(artifacts.active('hypothesis.rule'), null);
    // A candidate that lost is refused by the gate, not by the reflection.
    const losing = l.proposePolicy({ run: verifiedRun(), summary: { ...summary, candidateWins: 1, candidateLosses: 9 }, payload: { rule: 'mean3' } });
    assert.equal(losing.gatePassed, false);
    assert.equal(losing.gateReason, 'CANDIDATE_DID_NOT_IMPROVE');
  } finally { artifacts.close(); }
});

test('a proposal needs a completed run and real paired evidence', () => {
  const l = loop({ policyArtifacts: { propose() { return { gatePassed: true }; } } });
  const summary = { paired: 10, candidateWins: 8, candidateLosses: 2, baselineErrorPaired: 100, candidateErrorPaired: 40, summaryHash: 'b'.repeat(64) };
  assert.throws(() => l.proposePolicy({ run: verifiedRun({ status: 'incomplete' }), summary, payload: {} }), /REFLECTION_RUN_NOT_COMPLETED/);
  assert.throws(() => l.proposePolicy({ run: verifiedRun(), summary: { ...summary, summaryHash: 'nothex' }, payload: {} }), /INVALID_REFLECTION_SUMMARY/);
});

test('a proposal without a policy registry is refused', () => {
  assert.throws(() => loop().proposePolicy({ run: verifiedRun(), summary: {}, payload: {} }), /REFLECTION_POLICY_UNAVAILABLE/);
});

test('the CLI refuses an unknown command', () => {
  const result = spawnSync(process.execPath, ['src/reflection-cli.mjs', 'nonsense'], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /INVALID_REFLECTION_COMMAND/);
});
