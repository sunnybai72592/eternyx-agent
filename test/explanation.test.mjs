import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuditChain } from '../src/audit-chain.mjs';
import { openDecisionExplanation, DECISION_EXPLANATION_SCHEMA, ENTRY_ROLES, ANSWERABLE_QUESTIONS, REFUSED_QUESTIONS } from '../src/decision-explanation.mjs';
import { runExplanationAcceptance, acceptExplanationEndToEnd } from '../src/explanation-acceptance.mjs';

const scope = { actor: 'explanation-operator', tenant: 'local' };
const MISSION = 'mission-t1';

function withChain(fn) {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-explanation-test-'));
  const chain = openAuditChain(join(root, 'chain.db'), { key: Buffer.from('explanation-test-key-0123456789abcdef', 'utf8'), clock: () => 1700000000000 });
  try { return fn(chain, populateChain(chain)); }
  finally { chain.close(); rmSync(root, { recursive: true, force: true }); }
}

function populateChain(chain) {
  const policy = chain.append(scope, 'policy.set', { policyId: 'policy-1', rule: 'reads only', approvedBy: 'operator-1' }, { missionId: MISSION });
  const approval = chain.append(scope, 'mandate.approved', { decisionId: 'approval-1', action: 'approved the mandate', reason: 'the operator asked for it', refs: [policy.seq] }, { missionId: MISSION });
  const decision = chain.append(scope, 'action.performed', { decisionId: 'action-1', action: 'read the queue', tool: 'reader', outcome: 'ok', reason: 'the mandate required it', refs: [approval.seq] }, { missionId: MISSION });
  const second = chain.append(scope, 'action.performed', { decisionId: 'action-2', action: 'wrote the summary', tool: 'writer', outcome: 'ok', refs: [decision.seq, decision.entryHash] }, { missionId: MISSION });
  return { policy, approval, decision, second };
}

test('the explanation names the chain and only the chain', () => {
  withChain(chain => {
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    const result = explanation.explain({ missionId: MISSION, decisionId: 'action-1' });
    assert.equal(result.schema, DECISION_EXPLANATION_SCHEMA);
    assert.equal(result.derivedFrom, 'the audit chain only');
    assert.equal(result.chain.valid, true);
  });
});

test('every recorded sentence carries a citation', () => {
  withChain(chain => {
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    const result = explanation.explain({ missionId: MISSION, decisionId: 'action-1' });
    const recorded = result.answer.filter(s => s.kind === 'recorded');
    assert.ok(recorded.length > 0);
    for (const sentence of recorded) {
      assert.ok(Array.isArray(sentence.cites));
      assert.ok(sentence.cites.length > 0);
      for (const cite of sentence.cites) assert.equal(Number.isSafeInteger(cite), true);
    }
  });
});

test('the grounds are traced by depth from the decision', () => {
  withChain(chain => {
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    const result = explanation.explain({ missionId: MISSION, decisionId: 'action-1' });
    assert.equal(result.grounds.length, 2);
    assert.equal(result.grounds[0].depth, 0);
    assert.equal(result.grounds[1].depth, 1);
    assert.ok(result.grounds[0].seq > result.grounds[1].seq);
    assert.equal(result.grounds[1].event, 'policy.set');
  });
});

test('a record cited twice keeps both citations', () => {
  withChain((chain, records) => {
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    const result = explanation.explain({ missionId: MISSION, decisionId: 'action-2' });
    const ground = result.grounds.find(g => g.entryHash === records.decision.entryHash);
    assert.ok(ground);
    const kinds = ground.citedBy.map(c => c.kind).sort();
    assert.deepEqual(kinds, ['hash', 'seq']);
  });
});

test('a decision that records no reason says so', () => {
  withChain(chain => {
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    const result = explanation.explain({ missionId: MISSION, decisionId: 'action-2' });
    assert.ok(result.unknowns.some(u => u.includes('records no reason')));
    assert.ok(result.answer.some(s => s.kind === 'absent' && s.text.includes('records no reason')));
  });
});

test('a citation that names nothing is refused', () => {
  withChain(chain => {
    chain.append(scope, 'action.performed', { decisionId: 'action-3', action: 'did a thing', refs: [9999] }, { missionId: MISSION });
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    assert.throws(() => explanation.explain({ missionId: MISSION, decisionId: 'action-3' }), /EXPLANATION_GROUND_MISSING/);
  });
});

test('a citation by an unknown hash is refused', () => {
  withChain(chain => {
    chain.append(scope, 'action.performed', { decisionId: 'action-4', action: 'did a thing', refs: ['b'.repeat(64)] }, { missionId: MISSION });
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    assert.throws(() => explanation.explain({ missionId: MISSION, decisionId: 'action-4' }), /EXPLANATION_GROUND_HASH_UNKNOWN/);
  });
});

test('a ground that came after the decision is refused', () => {
  withChain(chain => {
    const earlier = chain.append(scope, 'action.performed', { decisionId: 'early-1', action: 'did a thing' }, { missionId: MISSION });
    // A later record claims an entry that came after it as its ground.
    chain.append(scope, 'action.performed', { decisionId: 'late-1', action: 'did another thing', refs: [earlier.seq + 1] }, { missionId: MISSION });
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    assert.throws(() => explanation.explain({ missionId: MISSION, decisionId: 'late-1' }), /EXPLANATION_GROUND_AFTER_DECISION/);
  });
});

test('a broken chain is refused rather than narrated', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-explanation-tamper-'));
  const path = join(root, 'chain.db');
  const chain = openAuditChain(path, { key: Buffer.from('explanation-test-key-0123456789abcdef', 'utf8'), clock: () => 1700000000000 });
  try {
    populateChain(chain);
    // A writer with filesystem access rewrites a recorded payload. The chain
    // no longer verifies, so the explanation must refuse rather than narrate
    // a tampered record.
    const { DatabaseSync } = await import('node:sqlite');
    const tamper = new DatabaseSync(path);
    try {
      tamper.exec('DROP TRIGGER audit_no_update;');
      tamper.prepare('UPDATE audit_entries SET payload=? WHERE seq=2').run(JSON.stringify({ decisionId: 'approval-1', action: 'approved something else entirely' }));
    } finally { tamper.close(); }
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    assert.throws(() => explanation.explain({ missionId: MISSION, decisionId: 'action-1' }), /EXPLANATION_CHAIN_INVALID/);
  } finally { chain.close(); rmSync(root, { recursive: true, force: true }); }
});

test('an unknown decision is refused and a repeated id is refused', () => {
  withChain(chain => {
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    assert.throws(() => explanation.explain({ missionId: MISSION, decisionId: 'nothing' }), /DECISION_UNKNOWN/);
    chain.append(scope, 'action.performed', { decisionId: 'action-1', action: 'read the queue again' }, { missionId: MISSION });
    assert.throws(() => explanation.explain({ missionId: MISSION, decisionId: 'action-1' }), /DECISION_AMBIGUOUS/);
  });
});

test('the trace lists every decision with its grounds', () => {
  withChain(chain => {
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    const trace = explanation.trace({ missionId: MISSION });
    assert.equal(trace.decisions.length, 3);
    const first = trace.decisions.find(d => d.decisionId === 'action-1');
    assert.ok(first);
    assert.equal(first.grounds.length, 2);
  });
});

test('the console is told what it may not answer', () => {
  withChain(chain => {
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    const unsupported = explanation.unsupported({ missionId: MISSION, question: 'was it the right thing to do' });
    assert.equal(unsupported.answerable, false);
    assert.ok(unsupported.reasons.length > 0);
    assert.ok(unsupported.refusedKinds.includes('was-it-right'));
    for (const kind of ANSWERABLE_QUESTIONS) assert.ok(unsupported.answerableKinds.includes(kind));
  });
});

test('the evidence claims no model and no proven identity', () => {
  withChain(chain => {
    const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
    const evidence = explanation.evidence();
    assert.equal(evidence.decisionExplanationExercised, true);
    assert.equal(evidence.narrationModelWritten, false);
    assert.equal(evidence.modelCalls, 0);
    assert.equal(evidence.actorIdentityProven, false);
    assert.equal(evidence.externalChannelContacted, false);
  });
});

test('the surface refuses to open outside a rehearsal', () => {
  withChain(chain => {
    assert.throws(() => openDecisionExplanation(chain, { mode: 'locked' }), /DECISION_EXPLANATION_LOCKED/);
  });
});

test('the entry roles and the question lists are fixed', () => {
  assert.deepEqual(ENTRY_ROLES, ['decision', 'ground', 'context']);
  assert.ok(ANSWERABLE_QUESTIONS.includes('why-was-it-decided'));
  assert.ok(REFUSED_QUESTIONS.includes('who-really-is-the-actor'));
});

test('the acceptance passes end to end', async () => {
  const report = await acceptExplanationEndToEnd();
  assert.equal(report.state, 'passed');
  assert.equal(report.acceptance.stages.filter(s => s.state !== 'passed').length, 0);
  const run = await runExplanationAcceptance();
  assert.equal(run.passed, true);
});
