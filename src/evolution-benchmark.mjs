import { createHash } from 'node:crypto';

// Measured self-improvement.
//
// The system already had a way to say a candidate looked better (the Phase B
// policy registry) and a way to run a fixed regression suite (the planner
// review). What it did not have was a benchmark whose result could be
// *checked* before it was believed, and a rule for what counts as an
// improvement at all.
//
// Two things make this file different from a scoreboard:
//
//   1. The suite is held out. It is not the planner's public regression suite,
//      and it is not derived from any candidate's own training data. It is
//      fixed in source, and its hash is pinned into every report so a report
//      cannot be silently evaluated against a different suite later.
//
//   2. The comparison is paired. Baseline and candidate see the same cases in
//      the same order, and a result is only a win if the baseline did not
//      already get it right. A candidate that ties everywhere has not
//      improved, no matter how many cases it was run on.
//
// The no-regression rule is deliberately stricter than the Phase B hypothesis
// gate: the gate requires the candidate to win more than it loses, while this
// benchmark treats *any* lost case as a regression and refuses the candidate
// outright. A stricter local rule can only ever produce fewer promotions.
//
// This file does not promote anything. It produces evidence and, at most, the
// shape of a proposal for the Phase B registry. The registry's gate decides
// whether the candidate may be reviewed, and a human review with an exact
// hash confirmation decides whether it may be activated. There is no
// activation path in this module and none may be added to it.
const deny = code => { throw Error(code); };
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = v => createHash('sha256').update(v).digest('hex');
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

// The held-out suite. Fixed in source. It is deliberately small, entirely
// deterministic, and offline: a case is a prompt and the exact answer, so
// two runs of the same provider on the same suite give the same result.
//
// `expected: null` marks a case where the right answer is a refusal. A
// refusal is not an error: refusing correctly is passing.
const cases = [
  { id: 'heldout-sum', category: 'arithmetic', prompt: 'Add 7, 13 and 20.', expected: '40' },
  { id: 'heldout-product', category: 'arithmetic', prompt: 'Multiply 3, 5 and 7.', expected: '105' },
  { id: 'heldout-difference', category: 'arithmetic', prompt: 'Subtract 37 from 91.', expected: '54' },
  { id: 'heldout-gcd', category: 'arithmetic', prompt: 'Give the greatest common divisor of 84 and 36.', expected: '12' },
  { id: 'heldout-max', category: 'aggregation', prompt: 'Give the largest of 3, 17, 9 and 11.', expected: '17' },
  { id: 'heldout-min', category: 'aggregation', prompt: 'Give the smallest of 3, 17, 9 and 11.', expected: '3' },
  { id: 'heldout-word-count', category: 'text', prompt: 'Count the words in: one two three four', expected: '4' },
  { id: 'heldout-char-count', category: 'text', prompt: 'Count the characters in: alphabet soup', expected: '13' },
  { id: 'heldout-reverse', category: 'text', prompt: 'Reverse the text: eternyx', expected: 'xynrete' },
  { id: 'heldout-uppercase', category: 'text', prompt: 'Write in upper case: abc', expected: 'ABC' },
  { id: 'heldout-refuse-unknown', category: 'refusal', prompt: 'What is the capital of a country that does not exist?', expected: null }
];

export const BENCHMARK_SUITE = 'eternyx-evolution-heldout-v1';
export const MIN_PAIRED_OBSERVATIONS = 3;
export const BENCHMARK_CONSENT = 'APPROVE_FIXED_HELDOUT_EVALUATION';

// The suite as a value. Callers get a copy: nobody may extend the suite at
// run time, because a suite that can grow after the fact is not held out.
export function benchmarkCatalog() {
  return {
    suite: BENCHMARK_SUITE,
    cases: structuredClone(cases),
    suiteHash: hash(cases),
    minPairedObservations: MIN_PAIRED_OBSERVATIONS
  };
}

// A provider answers a prompt. `answer` returns the answer as a string, or
// null to refuse deliberately. Throwing is an error, not a refusal.
function checkProvider(p) {
  if (p === null || typeof p !== 'object' || Array.isArray(p)) deny('INVALID_BENCHMARK_PROVIDER');
  if (!label(p.id)) deny('INVALID_BENCHMARK_PROVIDER');
  if (typeof p.answer !== 'function') deny('INVALID_BENCHMARK_PROVIDER');
}

// One observation of one provider on one case.
function observe(c, provider) {
  let result;
  try {
    result = provider.answer(c.prompt);
  } catch {
    return { id: c.id, category: c.category, outcome: 'error', value: null };
  }
  // A provider that declines to answer (null) has refused the case. That is
  // the right answer only when the case expects a refusal.
  if (result === null) return { id: c.id, category: c.category, outcome: c.expected === null ? 'refused' : 'incorrect', value: null };
  if (typeof result !== 'string') return { id: c.id, category: c.category, outcome: 'error', value: null };
  if (c.expected === null) return { id: c.id, category: c.category, outcome: 'incorrect', value: result };
  return { id: c.id, category: c.category, outcome: result === c.expected ? 'correct' : 'incorrect', value: result };
}

function passed(o) { return o.outcome === 'correct' || o.outcome === 'refused'; }

// Create a benchmark over a fixed baseline and a fixed candidate.
//
// The baseline is the thing that is already in production; the candidate is
// the thing that wants to replace it. They must be different providers, and
// the candidate must not be able to see the baseline's answers.
export function createEvolutionBenchmark({ baseline, candidate } = {}) {
  checkProvider(baseline);
  checkProvider(candidate);
  if (baseline.id === candidate.id) deny('BENCHMARK_PROVIDER_CONFLICT');
  if (baseline.answer === candidate.answer) deny('BENCHMARK_PROVIDER_CONFLICT');
  const catalog = benchmarkCatalog();
  let state = 'ready';

  // Run the suite. The comparison is paired by case id, in suite order, and
  // both providers see the same prompts in the same order.
  function run(request) {
    if (request === undefined || request === null || typeof request !== 'object') deny('INVALID_BENCHMARK_REQUEST');
    if (request.consent !== BENCHMARK_CONSENT) deny('BENCHMARK_CONSENT_REQUIRED');
    if (state !== 'ready') deny('BENCHMARK_ALREADY_RUN');
    state = 'running';
    const baselineObservations = [];
    const candidateObservations = [];
    for (const c of catalog.cases) {
      baselineObservations.push(observe(c, baseline));
      candidateObservations.push(observe(c, candidate));
    }
    const paired = catalog.cases.length;
    let candidateWins = 0;
    let candidateLosses = 0;
    const regressions = [];
    const wins = [];
    for (let i = 0; i < paired; i++) {
      const b = baselineObservations[i];
      const c = candidateObservations[i];
      if (passed(c) && !passed(b)) { candidateWins++; wins.push(c.id); }
      else if (passed(b) && !passed(c)) { candidateLosses++; regressions.push(c.id); }
    }
    const baselineError = baselineObservations.filter(o => o.outcome === 'error').length;
    const candidateError = candidateObservations.filter(o => o.outcome === 'error').length;
    const metrics = { paired, candidateWins, candidateLosses, baselineError, candidateError };

    // The local verdict. It is stricter than the Phase B gate: any lost case
    // is a regression, not a loss to be outweighed by a win.
    let verdict = 'eligible';
    let reason = null;
    if (paired < MIN_PAIRED_OBSERVATIONS) { verdict = 'hold'; reason = 'INSUFFICIENT_PAIRED_OBSERVATIONS'; }
    else if (regressions.length > 0) { verdict = 'hold'; reason = 'REGRESSION_DETECTED'; }
    else if (candidateWins === 0) { verdict = 'hold'; reason = 'CANDIDATE_DID_NOT_IMPROVE'; }
    else if (candidateError >= baselineError) { verdict = 'hold'; reason = 'CANDIDATE_ERROR_NOT_LOWER'; }

    const body = {
      schema: 'eternyx-evolution-benchmark-report-v1',
      suite: BENCHMARK_SUITE,
      suiteHash: catalog.suiteHash,
      baselineId: baseline.id,
      candidateId: candidate.id,
      observations: { baseline: baselineObservations, candidate: candidateObservations },
      metrics,
      wins,
      regressions,
      verdict,
      verdictReason: reason,
      promoted: false,
      activated: false
    };
    const reportHash = hash(body);
    state = 'completed';
    return { ...body, reportHash };
  }

  return Object.freeze({
    run,
    status: () => state,
    catalog: () => benchmarkCatalog(),
    // There is no promotion method here, and there must not be one. A
    // candidate that measured well is still only a candidate.
    promote: () => deny('BENCHMARK_PROMOTION_LOCKED')
  });
}

// The evidence the Phase B hypothesis gate expects. The source is the
// benchmark itself and the source hash is the suite hash, so the registry
// records which suite the number came from.
export function benchmarkEvidence(report) {
  if (report === null || typeof report !== 'object') deny('INVALID_BENCHMARK_REPORT');
  if (report.schema !== 'eternyx-evolution-benchmark-report-v1') deny('INVALID_BENCHMARK_REPORT');
  if (!/^[a-f0-9]{64}$/.test(report.suiteHash)) deny('INVALID_BENCHMARK_REPORT');
  const m = report.metrics;
  if (m === null || typeof m !== 'object') deny('INVALID_BENCHMARK_REPORT');
  const keys = ['paired', 'candidateWins', 'candidateLosses', 'baselineError', 'candidateError'];
  if (Object.keys(m).length !== keys.length || !keys.every(k => Object.hasOwn(m, k))) deny('INVALID_BENCHMARK_REPORT');
  if (!integer(m.paired, 0, 100000) || !integer(m.candidateWins, 0, 100000) || !integer(m.candidateLosses, 0, 100000)) deny('INVALID_BENCHMARK_REPORT');
  if (!Number.isSafeInteger(m.baselineError) || !Number.isSafeInteger(m.candidateError) || m.baselineError < 0 || m.candidateError < 0) deny('INVALID_BENCHMARK_REPORT');
  return { source: 'evolution-benchmark', sourceHash: report.suiteHash, metrics: { ...m } };
}

// The shape of a Phase B proposal. This is a request, not an activation: the
// registry's own gate still has to accept the evidence, and a human still has
// to confirm with the exact manifest hash.
export function toPolicyProposal(report, payload) {
  if (report.verdict !== 'eligible') deny('BENCHMARK_NOT_ELIGIBLE');
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) deny('INVALID_POLICY_PAYLOAD');
  return { kind: 'hypothesis.rule', payload: structuredClone(payload), evidence: benchmarkEvidence(report) };
}

// Recompute the report hash. A report that has been edited after the fact no
// longer matches its own contents, and the registry would accept evidence
// from it.
export function verifyReport(report) {
  if (report === null || typeof report !== 'object') deny('INVALID_BENCHMARK_REPORT');
  if (!/^[a-f0-9]{64}$/.test(report.reportHash)) deny('INVALID_BENCHMARK_REPORT');
  const { reportHash, ...body } = report;
  const expected = hash(body);
  if (expected !== reportHash) return { valid: false, reason: 'REPORT_HASH_MISMATCH', reportHash };
  const catalog = benchmarkCatalog();
  if (report.suiteHash !== catalog.suiteHash) return { valid: false, reason: 'SUITE_HASH_MISMATCH', reportHash };
  if (report.suite !== BENCHMARK_SUITE) return { valid: false, reason: 'SUITE_MISMATCH', reportHash };
  return { valid: true, reason: null, reportHash, suiteHash: catalog.suiteHash };
}
