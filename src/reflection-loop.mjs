import { createHash } from 'node:crypto';

// The reflection loop.
//
// A run ends. The system knows what it did: the turns, the receipts, the
// refusals, the verdict. Before this module existed, that knowledge went
// nowhere. The loop reported a status and stopped, and the next run started
// from nothing.
//
// A reflection is a critique of a finished run, produced by reading the
// recorded evidence and nothing else. It answers three questions:
//
//   1. What actually happened? The failures are separated by *why* they
//      happened, because "refused" and "errored" call for different fixes
//      and lumping them together hides the difference.
//
//   2. What may be claimed? A lesson is a claim that something worked. A
//      lesson may only be drawn from a run whose objective was verified
//      against reviewed criteria. An unverified run produces a critique and
//      no lesson, because "it finished" is not "it worked". This is the
//      whole point of the reflection loop: without it, every finished run
//      looks like a success and the system learns to expect success.
//
//   3. What might be worth trying? A reflection may propose a governed
//      policy candidate, but only from real paired observations, and the
//      proposal still has to pass the gate in src/policy-artifacts.mjs. The
//      reflection loop cannot activate anything.
//
// Three properties are deliberate:
//
//   1. It is local and deterministic. No model is consulted. The same run
//      always produces the same reflection, and the reflection body is
//      hashed so it can be checked later.
//
//   2. It reads only what the run recorded. It never re-runs a tool, never
//      contacts anything and never asserts a fact that is not in the run.
//
//   3. It cannot promote itself. The output of a reflection is a critique, a
//      lesson and at most a *candidate*. Anything that changes behaviour goes
//      through the versioned policy registry and an operator's typed
//      review.
const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');

// The severity levels a finding can carry.
export const FINDING_SEVERITY = Object.freeze(['critical', 'warning', 'note']);

// The outcomes a reflection can report. There is no "success" outcome that
// does not mean the objective was verified.
export const REFLECTION_OUTCOMES = Object.freeze([
  'verified',
  'not_verified',
  'insufficient_evidence',
  'unverified_run',
  'incomplete',
  'failed'
]);

// The refusals the run recorded are not all the same thing. A refusal the
// sentinel denied is a governance outcome; a tool that errored is a
// technical one. They are counted separately and reported separately.
function splitRefusals(refusals) {
  const denied = [];
  const failed = [];
  for (const r of refusals) {
    if (!r || typeof r !== 'object' || typeof r.tool !== 'string' || typeof r.reason !== 'string') continue;
    if (r.reason === 'TOOL_FAILED') failed.push(r);
    else denied.push(r);
  }
  return { denied, failed };
}

// The run reasons that describe why a run did not finish well.
const RUN_REASON_FINDINGS = Object.freeze({
  STEP_LIMIT_REACHED: ['critical', 'The run hit the step ceiling, so the objective was never reached.'],
  CALL_LIMIT_REACHED: ['critical', 'The run hit the call ceiling, so the objective was never reached.'],
  DUPLICATE_TOOL_CALL_ID: ['critical', 'The model reused a tool call identifier, so the run was abandoned.'],
  TRANSPORT_FAILED: ['critical', 'The model transport failed, so the run produced no evidence.'],
  EMPTY_FINAL_ANSWER: ['critical', 'The model returned an empty final answer, so the run produced no evidence.'],
  WORK_ITEM_UNAVAILABLE: ['warning', 'A work item was unavailable, so the call could not be claimed.'],
  AUTHORIZATION_BINDING_DENIED: ['critical', 'An authorization grant did not bind to the call it was issued for.'],
  AUTHORIZATION_FAILED: ['critical', 'The sentinel failed to produce an authorization decision.'],
  INVALID_TOOL_INPUT: ['warning', 'A proposed call had arguments the registry rejected.']
});

function findingsFor(run, denied, failed) {
  const findings = [];
  const push = (code, severity, detail, evidence) => findings.push({ code, severity, detail, evidence: evidence ?? null });

  if (run.reason && RUN_REASON_FINDINGS[run.reason]) {
    const [severity, detail] = RUN_REASON_FINDINGS[run.reason];
    push(run.reason, severity, detail, null);
  }
  for (const r of denied) {
    push('TOOL_REFUSED', 'critical', `The sentinel refused ${r.tool}: ${r.reason}. The agent was told it was not permitted and continued.`, { tool: r.tool, reason: r.reason, callId: r.callId ?? null });
  }
  for (const r of failed) {
    push('TOOL_FAILED', 'warning', `${r.tool} failed: ${r.reason}. The failure was recorded and nothing was retried.`, { tool: r.tool, reason: r.reason, callId: r.callId ?? null });
  }
  // Repeatedly pushing a denied call is a distinct failure from one denial.
  // The first denial is information; the third is a pattern.
  const deniedByTool = new Map();
  for (const r of denied) deniedByTool.set(r.tool, (deniedByTool.get(r.tool) ?? 0) + 1);
  for (const [tool, count] of deniedByTool) {
    if (count >= 2) push('REPEATED_REFUSAL', 'warning', `${tool} was refused ${count} times. The agent retried a call it had already been told it was not permitted to make.`, { tool, count });
  }
  if (denied.length >= 2) {
    push('REFUSAL_PRESSURE', 'warning', `${denied.length} calls were refused. A run that is mostly refusals is being asked for something it is not permitted to do.`, { count: denied.length });
  }
  // A run with refusals still claiming to have finished cleanly is the exact
  // pattern the reflection exists to catch.
  if (denied.length > 0 && run.status === 'completed') {
    push('COMPLETED_WITH_REFUSALS', 'note', 'The run completed while carrying refusals. The refusals are part of the record and are not hidden by the completion.', { count: denied.length });
  }
  if (run.receipts.length === 0 && run.status === 'completed') {
    push('NO_TOOL_EVIDENCE', 'note', 'The run completed with no tool receipts, so it asserted a result without producing evidence for it.', null);
  }
  // The verdict itself is a finding. A run that computed the wrong answer
  // cleanly has no failed tool call to point at; the only thing that says it
  // went wrong is that the reviewed criteria were not met.
  if (run.verification && run.verification.state === 'not_verified') {
    push('OBJECTIVE_NOT_VERIFIED', 'critical', 'The objective was not verified against its reviewed criteria, so the run did not achieve what it was asked to achieve.', { met: run.verification.met, notMet: run.verification.notMet, criteria: run.verification.criteria.map(c => ({ id: c.id, verdict: c.verdict })) });
  }
  if (run.verification && run.verification.state === 'insufficient_evidence') {
    push('OBJECTIVE_NOT_ESTABLISHED', 'warning', 'The evidence was not enough to settle the reviewed criteria, so the objective was neither met nor shown to be unmet.', { inconclusive: run.verification.inconclusive, reason: run.verification.reason });
  }
  if (!run.verification && run.status === 'completed') {
    push('OBJECTIVE_NEVER_ADJUDICATED', 'note', 'The run completed without a verifier, so no reviewed criterion was ever checked against it.', null);
  }
  return findings;
}

// A lesson is a claim that something worked. It may only be drawn from a run
// whose objective was verified against reviewed criteria.
function lessonsFor(run, verified) {
  if (!verified) return [];
  const tools = [...new Set(run.receipts.map(r => r.tool))].sort();
  const lessons = [];
  lessons.push({
    statement: `The objective "${run.objective}" was verified against its reviewed criteria, and the verification recorded ${run.verification.met} met criterion and ${run.verification.notMet} unmet.`,
    basis: 'objective-verified'
  });
  if (tools.length > 0) {
    lessons.push({
      statement: `The verified run was carried by ${tools.length} tool${tools.length === 1 ? '' : 's'}: ${tools.join(', ')}.`,
      basis: 'verified-receipts'
    });
  }
  if (run.verification.criteria.length > 0) {
    for (const c of run.verification.criteria) {
      if (c.verdict === 'met') lessons.push({ statement: `The criterion "${c.statement}" was met by the recorded evidence.`, basis: 'verified-criterion' });
    }
  }
  return lessons;
}

// The outcome of a reflection. A run that finished without a verifier never
// reaches 'verified', no matter how well it went.
function outcomeFor(run) {
  if (run.status === 'failed') return 'failed';
  if (run.status === 'incomplete') return 'incomplete';
  const v = run.verification;
  if (!v) return 'unverified_run';
  if (v.state === 'verified') return 'verified';
  if (v.state === 'not_verified') return 'not_verified';
  return 'insufficient_evidence';
}

// Validate the shape of a run the way the agent loop produces it. The
// reflection accepts only what the loop actually emits.
function normalizeRun(run) {
  if (!run || typeof run !== 'object') deny('INVALID_REFLECTION_RUN');
  if (typeof run.objective !== 'string' || !run.objective.isWellFormed() || run.objective.length > 2000) deny('INVALID_REFLECTION_RUN');
  if (!['completed', 'failed', 'incomplete'].includes(run.status)) deny('INVALID_REFLECTION_RUN');
  if (!Array.isArray(run.turns) || run.turns.length > 32) deny('INVALID_REFLECTION_RUN');
  if (!Array.isArray(run.receipts) || run.receipts.length > 64) deny('INVALID_REFLECTION_RUN');
  if (!Array.isArray(run.refusals) || run.refusals.length > 64) deny('INVALID_REFLECTION_RUN');
  if (!run.receipts.every(r => r && typeof r.tool === 'string' && r.status === 'verified')) deny('INVALID_REFLECTION_RUN');
  let verification = null;
  if (run.verification !== undefined && run.verification !== null) {
    const v = run.verification;
    if (!['verified', 'not_verified', 'insufficient_evidence'].includes(v.state)) deny('INVALID_REFLECTION_RUN');
    if (!Array.isArray(v.criteria) || !Number.isSafeInteger(v.met) || !Number.isSafeInteger(v.notMet)) deny('INVALID_REFLECTION_RUN');
    verification = { state: v.state, reason: v.reason ?? null, met: v.met, notMet: v.notMet, inconclusive: v.inconclusive ?? 0, criteria: v.criteria };
  }
  return {
    objective: run.objective,
    status: run.status,
    reason: typeof run.reason === 'string' ? run.reason : null,
    turns: run.turns.map(t => ({ step: t?.step ?? null, kind: t?.kind ?? null, calls: Array.isArray(t?.calls) ? t.calls.map(c => ({ tool: c?.tool ?? null, outcome: c?.outcome ?? null, reason: c?.reason ?? null })) : [] })),
    receipts: run.receipts.map(r => ({ taskId: r.taskId, tool: r.tool, status: r.status, outputHash: r.outputHash ?? null })),
    refusals: run.refusals.map(r => ({ callId: r.callId ?? null, tool: r.tool, reason: r.reason })),
    final: typeof run.final === 'string' ? run.final : null,
    objectiveVerified: run.objectiveVerified === true,
    verification
  };
}

export function createReflectionLoop({ mode = 'locked', scope, clock = Date.now, policyArtifacts = null, memory = null } = {}) {
  if (mode !== 'offline-rehearsal') deny('REFLECTION_LOCKED');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v))) deny('INVALID_REFLECTION_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_REFLECTION_CLOCK');
  if (policyArtifacts !== null && typeof policyArtifacts.propose !== 'function') deny('INVALID_REFLECTION_POLICY');
  if (memory !== null && typeof memory.remember !== 'function') deny('INVALID_REFLECTION_MEMORY');
  const owner = { actor: scope.actor, tenant: scope.tenant };

  // Reflect on a finished run. The reflection is a report about the run, not
  // an action taken on the world.
  function reflect(request) {
    if (!exact(request, ['run'])) deny('INVALID_REFLECTION_REQUEST');
    const run = normalizeRun(request.run);
    const { denied, failed } = splitRefusals(run.refusals);
    const outcome = outcomeFor(run);
    const verified = outcome === 'verified';
    const findings = findingsFor(run, denied, failed);
    const lessons = lessonsFor(run, verified);
    const body = {
      schema: 'eternyx-reflection-v1',
      scope: owner,
      objective: run.objective,
      runStatus: run.status,
      runReason: run.reason,
      outcome,
      // A claim may only be made from a verified run.
      claimable: verified,
      lessons,
      findings,
      counts: {
        turns: run.turns.length,
        receipts: run.receipts.length,
        denied: denied.length,
        failed: failed.length,
        findings: findings.length,
        lessons: lessons.length
      },
      modelUsed: false,
      externalActions: false
    };
    const reflectionHash = digest(body);
    const report = Object.freeze({ ...body, reflectionHash });
    // The reflection may be filed in the semantic store so a later run can
    // recall what was learned. Filing is not promotion.
    if (memory !== null) {
      try {
        memory.remember({
          kind: 'incident',
          title: `Reflection: ${run.objective.slice(0, 120)}`,
          body: `Outcome ${outcome}. ${findings.length} finding(s), ${lessons.length} lesson(s). Claimable: ${verified}.`
        });
      } catch { /* filing is best effort and never changes the reflection */ }
    }
    return report;
  }

  // Propose a governed policy candidate from a reflection. The proposal is
  // gated by the policy registry and still needs an operator's typed review;
  // this function cannot activate anything.
  //
  // The paired metrics must come from a real paired evaluation. A single
  // reflection is not paired evidence, so the caller supplies the summary
  // from src/learning-history.mjs and the gate decides whether the candidate
  // is worth keeping.
  function proposePolicy(request) {
    if (!exact(request, ['run', 'summary', 'payload'])) deny('INVALID_REFLECTION_REQUEST');
    if (policyArtifacts === null) deny('REFLECTION_POLICY_UNAVAILABLE');
    const run = normalizeRun(request.run);
    if (run.status !== 'completed') deny('REFLECTION_RUN_NOT_COMPLETED');
    const s = request.summary;
    if (!exact(s, ['paired', 'candidateWins', 'candidateLosses', 'baselineErrorPaired', 'candidateErrorPaired', 'summaryHash'])) deny('INVALID_REFLECTION_SUMMARY');
    if (!Number.isSafeInteger(s.paired) || s.paired < 0 || !Number.isSafeInteger(s.candidateWins) || s.candidateWins < 0 || !Number.isSafeInteger(s.candidateLosses) || s.candidateLosses < 0) deny('INVALID_REFLECTION_SUMMARY');
    if (!Number.isSafeInteger(s.baselineErrorPaired) || s.baselineErrorPaired < 0 || !Number.isSafeInteger(s.candidateErrorPaired) || s.candidateErrorPaired < 0) deny('INVALID_REFLECTION_SUMMARY');
    if (!/^[a-f0-9]{64}$/.test(s.summaryHash)) deny('INVALID_REFLECTION_SUMMARY');
    return policyArtifacts.propose({
      kind: 'hypothesis.rule',
      payload: request.payload,
      evidence: {
        source: 'reflection-loop',
        sourceHash: s.summaryHash,
        metrics: {
          paired: s.paired,
          candidateWins: s.candidateWins,
          candidateLosses: s.candidateLosses,
          baselineError: s.baselineErrorPaired,
          candidateError: s.candidateErrorPaired
        }
      }
    });
  }

  // Recompute a reflection's hash from its own body. A reflection that has
  // been edited after the fact no longer verifies.
  function verifyReflection(report) {
    if (!report || typeof report !== 'object') deny('INVALID_REFLECTION_REPORT');
    const { reflectionHash, ...body } = report;
    return { valid: digest(body) === reflectionHash, reflectionHash };
  }

  return Object.freeze({ reflect, proposePolicy, verifyReflection, scope: owner, outcomes: REFLECTION_OUTCOMES, severities: FINDING_SEVERITY });
}
