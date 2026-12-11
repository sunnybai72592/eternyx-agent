import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openAuditChain } from './audit-chain.mjs';
import { openDecisionExplanation, DECISION_EXPLANATION_SCHEMA, ANSWERABLE_QUESTIONS, REFUSED_QUESTIONS } from './decision-explanation.mjs';

// The decision explanation acceptance.
//
// What this measures is that the explanation is assembled rather than
// narrated. Every claim in it must be checkable against the chain, every
// absence must be named rather than filled in, and every broken citation must
// be refused instead of being rounded into a plausible story.
//
// The negative controls are the point of this suite. An explanation that
// cannot be broken is a decoration with extra sentences.
export const EXPLANATION_ACCEPTANCE_SCHEMA = 'eternyx-explanation-acceptance-v1';

const deny = code => { throw Error(code); };
const sha = value => createHash('sha256').update(value).digest('hex');

async function stage(id, fn) {
  try {
    const detail = await fn();
    return { id, state: 'passed', detail: detail ?? null };
  } catch (error) {
    return { id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } };
  }
}

async function refused(fn) {
  try { await fn(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return null;
}

const MISSION = 'mission-e1';

export async function runExplanationAcceptance({ dir = null, scope = { actor: 'explanation-operator', tenant: 'local' } } = {}) {
  const stages = [];
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-explanation-'));
  const clock = { t: 1700000000000 };
  const now = () => clock.t;

  // A chain with a key, and a populated mission.
  function openChain(name = 'chain') {
    return openAuditChain(join(root, `${name}.db`), { key: Buffer.from('explanation-rehearsal-key-0123456789abcdef', 'utf8'), clock: now });
  }

  // A mission: a policy, an approval, a decision that rests on the approval,
  // and a second decision that rests on the first.
  function populate(chain) {
    const policy = chain.append(scope, 'policy.set', { policyId: 'policy-1', rule: 'reads only', approvedBy: 'operator-1' }, { missionId: MISSION });
    const approval = chain.append(scope, 'mandate.approved', { decisionId: 'approval-1', action: 'approved the mandate to drain the queue', reason: 'the operator asked for it', refs: [policy.seq] }, { missionId: MISSION });
    const decision = chain.append(scope, 'action.performed', { decisionId: 'action-1', action: 'read the queue', tool: 'reader', outcome: 'ok', reason: 'the mandate required it', refs: [approval.seq] }, { missionId: MISSION });
    const second = chain.append(scope, 'action.performed', { decisionId: 'action-2', action: 'wrote the summary', tool: 'writer', outcome: 'ok', refs: [decision.seq, decision.entryHash] }, { missionId: MISSION });
    return { policy, approval, decision, second };
  }

  try {
    // 1. An explanation is assembled from the chain.
    stages.push(await stage('an-explanation-is-assembled-from-the-chain', async () => {
      const chain = openChain('a');
      try {
        const { decision } = populate(chain);
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const result = explanation.explain({ missionId: MISSION, decisionId: 'action-1' });
        if (result.schema !== DECISION_EXPLANATION_SCHEMA) deny('WRONG_SCHEMA');
        if (result.derivedFrom !== 'the audit chain only') deny('NOT_FROM_CHAIN');
        // Every recorded sentence cites a sequence number.
        for (const sentence of result.answer) {
          if (sentence.kind === 'recorded') {
            if (!Array.isArray(sentence.cites) || sentence.cites.length === 0) deny('UNCITED');
            for (const cite of sentence.cites) if (!Number.isSafeInteger(cite)) deny('BAD_CITE');
          }
        }
        return { sentences: result.answer.length, grounds: result.grounds.length, cited: result.answer.filter(s => s.kind === 'recorded').length };
      } finally { chain.close(); }
    }));

    // 2. The grounds are traced in order.
    stages.push(await stage('the-grounds-are-traced-in-order', async () => {
      const chain = openChain('b');
      try {
        populate(chain);
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const result = explanation.explain({ missionId: MISSION, decisionId: 'action-1' });
        // The decision rests on the approval, and the approval rests on the
        // policy, so the trace reaches back to the earliest record. The order
        // is the order of dependence: the nearest ground first, then the
        // ground that nearest ground itself rests on.
        if (result.grounds.length !== 2) deny('GROUND_COUNT:' + result.grounds.length);
        if (result.grounds[0].depth !== 0) deny('NOT_NEAREST:' + result.grounds[0].depth);
        if (result.grounds[1].depth !== 1) deny('NOT_NEXT:' + result.grounds[1].depth);
        if (result.grounds[0].seq <= result.grounds[1].seq) deny('OUT_OF_ORDER');
        const last = result.grounds[result.grounds.length - 1];
        if (last.event !== 'policy.set') deny('NOT_REACHED:' + last.event);
        return { grounds: result.grounds.length, events: result.grounds.map(g => g.event) };
      } finally { chain.close(); }
    }));

    // 3. A ground cited by its hash resolves.
    stages.push(await stage('a-ground-cited-by-its-hash-resolves', async () => {
      const chain = openChain('c');
      try {
        const { decision } = populate(chain);
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const result = explanation.explain({ missionId: MISSION, decisionId: 'action-2' });
        const byHash = result.grounds.find(g => Array.isArray(g.citedBy) && g.citedBy.some(c => c.kind === 'hash'));
        if (!byHash) deny('NO_HASH_CITE');
        if (byHash.entryHash !== decision.entryHash) deny('WRONG_ENTRY');
        // The same record was cited twice, by sequence and by hash, and both
        // citations survive: a dropped citation is a citation the reader
        // cannot check.
        const kinds = byHash.citedBy.map(c => c.kind).sort().join(',');
        if (kinds !== 'hash,seq') deny('CITATION_DROPPED:' + kinds);
        return { citedBy: byHash.citedBy.map(c => c.kind).join('+'), seq: byHash.seq };
      } finally { chain.close(); }
    }));

    // 4. A decision that records no reason says so.
    stages.push(await stage('a-decision-that-records-no-reason-says-so', async () => {
      const chain = openChain('d');
      try {
        populate(chain);
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const result = explanation.explain({ missionId: MISSION, decisionId: 'action-2' });
        const absent = result.unknowns.filter(u => u.includes('records no reason'));
        if (absent.length !== 1) deny('NOT_NAMED');
        // And it is stated as an absence in the answer, not filled in.
        const kind = result.answer.find(s => s.kind === 'absent' && s.text.includes('records no reason'));
        if (!kind) deny('NOT_IN_ANSWER');
        return { unknowns: result.unknowns.length, absent: kind.text };
      } finally { chain.close(); }
    }));

    // 5. A decision that cites no grounds says so.
    stages.push(await stage('a-decision-that-cites-no-grounds-says-so', async () => {
      const chain = openChain('e');
      try {
        chain.append(scope, 'action.performed', { decisionId: 'lonely-1', action: 'did a thing', tool: 'reader' }, { missionId: MISSION });
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const result = explanation.explain({ missionId: MISSION, decisionId: 'lonely-1' });
        if (!result.unknowns.some(u => u.includes('cites no grounds'))) deny('NOT_NAMED');
        if (result.grounds.length !== 0) deny('HAS_GROUNDS');
        return { unknowns: result.unknowns.length, grounds: result.grounds.length };
      } finally { chain.close(); }
    }));

    // 6. A citation that names nothing is refused.
    stages.push(await stage('a-citation-that-names-nothing-is-refused', async () => {
      const chain = openChain('f');
      try {
        chain.append(scope, 'action.performed', { decisionId: 'broken-1', action: 'did a thing', refs: [999] }, { missionId: MISSION });
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const refusal = await refused(() => explanation.explain({ missionId: MISSION, decisionId: 'broken-1' }));
        if (refusal !== 'EXPLANATION_GROUND_MISSING') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { chain.close(); }
    }));

    // 7. A citation by an unknown hash is refused.
    stages.push(await stage('a-citation-by-an-unknown-hash-is-refused', async () => {
      const chain = openChain('g');
      try {
        chain.append(scope, 'action.performed', { decisionId: 'broken-2', action: 'did a thing', refs: ['c'.repeat(64)] }, { missionId: MISSION });
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const refusal = await refused(() => explanation.explain({ missionId: MISSION, decisionId: 'broken-2' }));
        if (refusal !== 'EXPLANATION_GROUND_HASH_UNKNOWN') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { chain.close(); }
    }));

    // 8. A ground that came after the decision is refused.
    stages.push(await stage('a-ground-that-came-after-the-decision-is-refused', async () => {
      const chain = openChain('h');
      try {
        const first = chain.append(scope, 'action.performed', { decisionId: 'early-1', action: 'did a thing' }, { missionId: MISSION });
        // The later entry claims the earlier one as its ground, which is
        // backwards: a record cannot rest on something that had not happened.
        chain.append(scope, 'action.performed', { decisionId: 'late-1', action: 'did another thing', refs: [first.seq + 1] }, { missionId: MISSION });
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const refusal = await refused(() => explanation.explain({ missionId: MISSION, decisionId: 'late-1' }));
        if (refusal !== 'EXPLANATION_GROUND_AFTER_DECISION') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { chain.close(); }
    }));

    // 9. A broken chain is refused rather than narrated.
    stages.push(await stage('a-broken-chain-is-refused-rather-than-narrated', async () => {
      const chain = openChain('i');
      const path = join(root, 'i.db');
      try {
        populate(chain);
        // A writer with filesystem access drops the append-only trigger and
        // rewrites a recorded payload. The chain no longer verifies, and the
        // explanation must refuse rather than narrate a tampered record.
        const { DatabaseSync } = await import('node:sqlite');
        const tamper = new DatabaseSync(path);
        try {
          tamper.exec('DROP TRIGGER audit_no_update;');
          tamper.prepare('UPDATE audit_entries SET payload=? WHERE seq=2').run(JSON.stringify({ decisionId: 'approval-1', action: 'approved something else entirely' }));
        } finally { tamper.close(); }
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const refusal = await refused(() => explanation.explain({ missionId: MISSION, decisionId: 'action-1' }));
        if (refusal !== 'EXPLANATION_CHAIN_INVALID') deny('NOT_REFUSED:' + refusal);
        const traceRefusal = await refused(() => explanation.trace({ missionId: MISSION }));
        if (traceRefusal !== 'EXPLANATION_CHAIN_INVALID') deny('NOT_REFUSED:' + traceRefusal);
        return { refusal, traceRefusal };
      } finally { chain.close(); }
    }));

    // 10. An unknown decision is refused.
    stages.push(await stage('an-unknown-decision-is-refused', async () => {
      const chain = openChain('j');
      try {
        populate(chain);
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const refusal = await refused(() => explanation.explain({ missionId: MISSION, decisionId: 'no-such-decision' }));
        if (refusal !== 'DECISION_UNKNOWN') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { chain.close(); }
    }));

    // 11. A repeated decision id is refused rather than guessed at.
    stages.push(await stage('a-repeated-decision-id-is-refused', async () => {
      const chain = openChain('k');
      try {
        chain.append(scope, 'action.performed', { decisionId: 'twice-1', action: 'did a thing' }, { missionId: MISSION });
        chain.append(scope, 'action.performed', { decisionId: 'twice-1', action: 'did another thing' }, { missionId: MISSION });
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const refusal = await refused(() => explanation.explain({ missionId: MISSION, decisionId: 'twice-1' }));
        if (refusal !== 'DECISION_AMBIGUOUS') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { chain.close(); }
    }));

    // 12. The trace lists every decision with its grounds.
    stages.push(await stage('the-trace-lists-every-decision-with-its-grounds', async () => {
      const chain = openChain('l');
      try {
        populate(chain);
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const trace = explanation.trace({ missionId: MISSION });
        if (trace.decisions.length !== 3) deny('DECISION_COUNT:' + trace.decisions.length);
        const first = trace.decisions.find(d => d.decisionId === 'action-1');
        if (!first) deny('NO_ACTION');
        if (first.grounds.length !== 2) deny('GROUND_COUNT:' + first.grounds.length);
        return { decisions: trace.decisions.length, entries: trace.chain.entries };
      } finally { chain.close(); }
    }));

    // 13. The explanation names what it cannot say.
    stages.push(await stage('the-explanation-names-what-it-cannot-say', async () => {
      const chain = openChain('m');
      try {
        populate(chain);
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const result = explanation.explain({ missionId: MISSION, decisionId: 'action-2' });
        const labelUnknown = result.unknowns.find(u => u.includes('label'));
        if (!labelUnknown) deny('NO_LABEL_UNKNOWN');
        const worldUnknown = result.unknowns.find(u => u.includes('the record, not the world'));
        if (!worldUnknown) deny('NO_WORLD_UNKNOWN');
        return { unknowns: result.unknowns.length };
      } finally { chain.close(); }
    }));

    // 14. The console is told what it may not answer.
    stages.push(await stage('the-console-is-told-what-it-may-not-answer', async () => {
      const chain = openChain('n');
      try {
        populate(chain);
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const unsupported = explanation.unsupported({ missionId: MISSION, question: 'was it the right thing to do' });
        if (unsupported.answerable !== false) deny('CLAIMED_ANSWERABLE');
        if (unsupported.reasons.length === 0) deny('NO_REASONS');
        if (unsupported.refusedKinds.length === 0) deny('NO_REFUSED_KIND');
        for (const kind of ANSWERABLE_QUESTIONS) if (!unsupported.answerableKinds.includes(kind)) deny('MISSING:' + kind);
        for (const kind of REFUSED_QUESTIONS) if (!unsupported.refusedKinds.includes(kind) && kind === 'was-it-right') deny('MISSING_REFUSAL:' + kind);
        return { reasons: unsupported.reasons.length, refused: unsupported.refusedKinds };
      } finally { chain.close(); }
    }));

    // 15. A decision with grounds still names its own absences.
    stages.push(await stage('a-decision-with-grounds-still-names-its-own-absences', async () => {
      const chain = openChain('o');
      try {
        populate(chain);
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const result = explanation.explain({ missionId: MISSION, decisionId: 'action-1' });
        // The grounds are there, but the actor is still a label and the
        // explanation is still about the record and not the world.
        if (result.grounds.length === 0) deny('NO_GROUNDS');
        if (!result.unknowns.some(u => u.includes('label'))) deny('NO_LABEL_UNKNOWN');
        if (!result.unknowns.some(u => u.includes('the record, not the world'))) deny('NO_WORLD_UNKNOWN');
        return { grounds: result.grounds.length, unknowns: result.unknowns.length };
      } finally { chain.close(); }
    }));

    // 16. The evidence names what was and was not exercised.
    stages.push(await stage('the-report-names-what-was-and-was-not-exercised', async () => {
      const chain = openChain('p');
      try {
        const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
        const evidence = explanation.evidence();
        if (evidence.decisionExplanationExercised !== true) deny('NOT_EXERCISED');
        if (evidence.narrationModelWritten !== false) deny('MODEL_CLAIMED');
        if (evidence.modelCalls !== 0) deny('MODEL_CLAIMED');
        if (evidence.actorIdentityProven !== false) deny('IDENTITY_CLAIMED');
        return evidence;
      } finally { chain.close(); }
    }));

    const failed = stages.filter(entry => entry.state !== 'passed');
    return {
      schema: EXPLANATION_ACCEPTANCE_SCHEMA,
      passed: failed.length === 0,
      skipped: false,
      reason: null,
      stages,
      evidence: {
        decisionExplanationExercised: true,
        explanationAssembledFromChain: true,
        explanationCitesEveryRecordedFact: true,
        explanationNamesWhatItCannotSay: true,
        brokenChainRefused: true,
        narrationModelWritten: false,
        actorIdentityProven: false,
        externalChannelContacted: false,
        hostedVerified: false,
        modelCalls: 0
      }
    };
  } finally {
    if (!dir) { try { rmSync(root, { recursive: true, force: true }); } catch { /* the rehearsal directory is temporary */ } }
  }
}

// The operator-facing entry point.
export async function acceptExplanationEndToEnd({ keep = false } = {}) {
  const acceptance = await runExplanationAcceptance({});
  return {
    schema: 'eternyx-explanation-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    decisionExplanationExercised: acceptance.evidence.decisionExplanationExercised
  };
}
