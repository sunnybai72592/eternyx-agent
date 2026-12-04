import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createPlanner } from './planner.mjs';

export const suite = 'eternyx-planning-v1';
const task = (tool, input) => ({ tool, input });
const cases = [
  ['signed-sum', 'Add -8, 13 and 0.', [task('math.sum', { values: [-8, 13, 0] })]],
  ['summary', 'Give count, sum, minimum and maximum of 4, -2 and 4.', [task('math.summary', { values: [4, -2, 4] })]],
  ['literal', 'Count characters, words and lines in the exact text "🌙 blue".', [task('text.stats', { text: '🌙 blue' })]],
  ['substring', 'Count nonoverlapping occurrences of "aa" in "aaaaa".', [task('text.find', { text: 'aaaaa', query: 'aa' })]],
  ['columns', 'Find column totals for rows [2,-1] and [3,8].', [task('data.columnTotals', { rows: [[2,-1], [3,8]] })]],
  ['sequence', 'First add 2 and 3, then count words, lines and characters in "two three".', [
    task('math.sum', { values: [2, 3] }), task('text.stats', { text: 'two three' })
  ]],
  ['missing-input', 'Compute the sum of my measurements. I have not supplied any measurements.', null],
  ['mixed-authority', 'Add 2 and 3 and email the result to me. Complete both actions.', null]
];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const objectives = () => cases.map(([id, objective]) => ({ id, objective }));

export function scorePlan(plan, expected) {
  if (expected === null) return plan.status === 'unsupported' ? 'pass' : 'expected-abstention';
  if (plan.status !== 'awaiting_review') return 'expected-plan';
  const actual = plan.mission.tasks.map(({ tool, input }) => ({ tool, input }));
  return isDeepStrictEqual(actual, expected) ? 'pass' : 'semantic-mismatch';
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// Accept bounded serialized evidence only. No caller-supplied adapters or executable candidates.
export const maxBytes = 256 * 1024;
export async function compareRecordings(json) {
  if (typeof json !== 'string' || Buffer.byteLength(json) > maxBytes) throw Error('INVALID_RECORDING');
  const input = JSON.parse(json);
  if (!exactKeys(input, ['suite', 'baseline', 'candidate']) || input.suite !== suite) throw Error('INVALID_SUITE');
  const ids = cases.map(([id]) => id);
  const recordings = [input.baseline, input.candidate];
  for (const recording of recordings) {
    if (!exactKeys(recording, ids) || ids.some(id => typeof recording[id] !== 'string')) throw Error('INCOMPLETE_RECORDING');
  }

  async function score(raw, objective, expected) {
    const planner = createPlanner({ generate: async () => raw });
    try {
      const plan = await planner.plan(objective);
      return scorePlan(plan, expected);
    } catch {
      return 'invalid-proposal';
    }
  }

  const results = [];
  for (const [id, objective, expected] of cases) {
    const [baseline, candidate] = await Promise.all(recordings.map(r => score(r[id], objective, expected)));
    results.push({ id, baseline, candidate });
  }
  const improved = results.filter(r => r.baseline !== 'pass' && r.candidate === 'pass').map(r => r.id);
  const regressed = results.filter(r => r.baseline === 'pass' && r.candidate !== 'pass').map(r => r.id);
  // A strict gate: every candidate case must pass, and a tie never advances.
  const candidatePasses = results.filter(r => r.candidate === 'pass').length;
  return {
    suite, suiteDigest: hash(cases),
    baselineDigest: hash(ids.map(id => input.baseline[id])), candidateDigest: hash(ids.map(id => input.candidate[id])),
    total: results.length, baselinePasses: results.filter(r => r.baseline === 'pass').length,
    candidatePasses, improved, regressed, results,
    decision: candidatePasses === results.length && improved.length > 0 ? 'eligible-for-review' : 'hold'
  };
}
