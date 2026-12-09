// Whole-objective verification.
//
// A tool receipt proves that one deterministic action produced one verified
// output. It says nothing about whether the objective as a whole was
// fulfilled. This module closes that gap in the only way that can be honest
// offline: the operator states, up front, the acceptance criteria that make
// the objective true, and an independent adjudicator scores each criterion
// against the recorded receipts.
//
// Three rules make the verdict meaningful:
//
//   1. Criteria are reviewed input, never model output. The agent cannot
//      invent the bar it is then judged against.
//   2. The adjudicator is a trusted local adapter. It may answer "unknown",
//      and an unknown is never rounded up to a pass.
//   3. Absent evidence is a distinct outcome. Missing receipts, an empty
//      criterion list or an exhausted budget produce
//      `insufficient_evidence`, never `verified`.
//
// The budget is hard. Every criterion costs one adjudication, the number of
// adjudications is capped, and a request that would exceed the cap is refused
// before the first adjudication happens. There is no retry and no escalation:
// the verifier cannot talk itself into a pass.
import { createHash } from 'node:crypto';

const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const bounded = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.isWellFormed() && !v.includes('\0') && Buffer.byteLength(v, 'utf8') <= max;
const cryptoHash = s => createHash('sha256').update(s).digest('hex');

const MAX_CRITERIA = 16;
const MAX_RECEIPTS = 64;
const MAX_RATIONALE = 512;

// A receipt is evidence only when the runtime says it was verified. An
// unverified or malformed receipt is dropped, so a failed call can never be
// counted towards an objective.
function usableReceipts(receipts) {
  if (!Array.isArray(receipts)) deny('INVALID_VERIFICATION_RECEIPTS');
  if (receipts.length > MAX_RECEIPTS) deny('VERIFICATION_RECEIPT_LIMIT');
  return receipts.filter(r => r && r.status === 'verified' && typeof r.tool === 'string' && typeof r.taskId === 'string' && r.output !== undefined && r.output !== null);
}

function normalizeCriteria(criteria) {
  if (!Array.isArray(criteria)) deny('INVALID_VERIFICATION_CRITERIA');
  if (criteria.length < 1 || criteria.length > MAX_CRITERIA) deny('INVALID_VERIFICATION_CRITERIA');
  const ids = new Set();
  return criteria.map(c => {
    if (!exact(c, ['id', 'statement']) || !label(c.id) || ids.has(c.id) || !bounded(c.statement, 500)) deny('INVALID_VERIFICATION_CRITERIA');
    ids.add(c.id);
    return { id: c.id, statement: c.statement };
  });
}

// The adjudicator is a trusted local adapter. It never sees a principal and
// never performs an action: it only scores one criterion against the
// recorded evidence. It may answer 'unknown', which the verifier treats as
// absent evidence rather than as a pass or a fail.
export function createObjectiveVerifier({ mode = 'locked', scope, clock = Date.now, adjudicator, maxAdjudications = 8 } = {}) {
  if (mode !== 'offline-rehearsal') deny('VERIFIER_LOCKED');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_VERIFIER_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_VERIFIER_CLOCK');
  if (typeof adjudicator?.adjudicate !== 'function') deny('INVALID_VERIFIER_ADJUDICATOR');
  if (!integer(maxAdjudications, 1, 32)) deny('INVALID_VERIFIER_BUDGET');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  let last = -1;
  const now = () => { const t = clock(); if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 300000) || t < last) deny('INVALID_VERIFIER_CLOCK'); last = t; return t; };

  async function verify(request) {
    if (!exact(request, ['objective', 'criteria', 'receipts', 'final'])) deny('INVALID_VERIFICATION_REQUEST');
    if (!bounded(request.objective, 2000)) deny('INVALID_VERIFICATION_OBJECTIVE');
    const criteria = normalizeCriteria(request.criteria);
    const receipts = usableReceipts(request.receipts);
    const final = request.final === null || request.final === undefined ? null : request.final;
    if (final !== null && !bounded(final, 20000)) deny('INVALID_VERIFICATION_FINAL');
    const at = now();
    const base = {
      schema: 'eternyx-objective-verification-v1',
      scope: owner,
      objective: request.objective,
      receiptsUsed: receipts.length,
      budget: maxAdjudications,
      verifiedAt: at,
      externalActions: false,
      modelUsed: true
    };
    // The budget is checked before any adjudication is spent. A request that
    // cannot be fully adjudicated is refused as unverified work, not
    // partially adjudicated into a convenient answer.
    if (criteria.length > maxAdjudications) {
      return Object.freeze({
        ...base,
        state: 'insufficient_evidence',
        reason: 'ADJUDICATION_BUDGET_EXHAUSTED',
        objectiveVerified: false,
        criteria: [],
        met: 0,
        notMet: 0,
        inconclusive: 0,
        adjudications: 0
      });
    }
    if (receipts.length === 0) {
      return Object.freeze({
        ...base,
        state: 'insufficient_evidence',
        reason: 'NO_VERIFIED_RECEIPTS',
        objectiveVerified: false,
        criteria: [],
        met: 0,
        notMet: 0,
        inconclusive: 0,
        adjudications: 0
      });
    }
    const results = [];
    let adjudications = 0;
    let unknown = 0;
    for (const criterion of criteria) {
      let outcome;
      try {
        outcome = await adjudicator.adjudicate({ scope: owner, objective: request.objective, criterion, criteria, receipts, final, remaining: maxAdjudications - adjudications });
      } catch {
        outcome = { verdict: 'unknown', rationale: 'ADJUDICATOR_FAILED' };
      }
      adjudications++;
      const verdict = outcome?.verdict === 'met' || outcome?.verdict === 'not_met' || outcome?.verdict === 'unknown' ? outcome.verdict : 'unknown';
      if (verdict === 'unknown') unknown++;
      const rationale = typeof outcome?.rationale === 'string' && outcome.rationale.length > 0 && outcome.rationale.length <= MAX_RATIONALE ? outcome.rationale : 'UNSTATED';
      results.push(Object.freeze({ id: criterion.id, statement: criterion.statement, verdict, rationale }));
    }
    const met = results.filter(r => r.verdict === 'met').length;
    const notMet = results.filter(r => r.verdict === 'not_met').length;
    let state;
    let reason;
    if (unknown > 0) { state = 'insufficient_evidence'; reason = 'ADJUDICATOR_INCONCLUSIVE'; }
    else if (notMet > 0) { state = 'not_verified'; reason = 'CRITERION_NOT_MET'; }
    else { state = 'verified'; reason = 'ALL_CRITERIA_MET'; }
    const body = {
      ...base,
      state,
      reason,
      objectiveVerified: state === 'verified',
      criteria: results,
      met,
      notMet,
      inconclusive: unknown,
      adjudications
    };
    return Object.freeze({ ...body, verificationHash: cryptoHash(JSON.stringify(body)) });
  }

  return Object.freeze({ verify, budget: maxAdjudications, scope: owner });
}

// A deterministic local adjudicator for the common case: each criterion names
// the tool output that satisfies it. It is intentionally simple and entirely
// offline, so the release gate can prove the verifier's behaviour without a
// model, a provider or a network.
export function createToolEvidenceAdjudicator() {
  return Object.freeze({
    async adjudicate({ criterion, receipts }) {
      const statement = String(criterion.statement || '');
      const m = /^tool:([A-Za-z0-9_.-]{1,64})\.([A-Za-z0-9_]{1,64})\s*==\s*(-?\d{1,12})$/.exec(statement);
      if (!m) return { verdict: 'unknown', rationale: 'CRITERION_NOT_EVIDENCE_BOUND' };
      const [, tool, field, expected] = m;
      const hit = receipts.find(r => r.tool === tool && r.output && typeof r.output === 'object' && Object.hasOwn(r.output, field) && r.output[field] === Number(expected));
      if (hit) return { verdict: 'met', rationale: 'RECEIPT_MATCHES_CRITERION' };
      const sameTool = receipts.filter(r => r.tool === tool);
      if (sameTool.length > 0) return { verdict: 'not_met', rationale: 'RECEIPT_CONTRADICTS_CRITERION' };
      return { verdict: 'unknown', rationale: 'NO_RECEIPT_FOR_TOOL' };
    }
  });
}
