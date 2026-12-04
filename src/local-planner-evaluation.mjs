import { createHash, randomBytes } from 'node:crypto';
import { createOllamaAdapter } from './ollama.mjs';
import { installedDigest } from './local-model-acceptance.mjs';
import { createPlanner } from './planner.mjs';
import { scorePlan } from './reasoning-benchmark.mjs';

const suite = 'eternyx-seeded-planning-v1';
const task = (tool, input) => ({tool, input});

function casesFor(seed) {
  const bytes = createHash('sha256').update(suite + ':' + seed).digest();
  const values = [bytes[0] + 1, -bytes[1] - 1, bytes[2]];
  const label = 'sample-' + bytes.subarray(3,7).toString('hex');
  const literal = label + ' ' + label;
  const table = [[values[0], values[1]], [values[2], 0]];
  return [
    ['summary', 'Return the count, sum, minimum and maximum for ' + JSON.stringify(values) + '.', [task('math.summary',{values})]],
    ['columns', 'Total each column of the matrix ' + JSON.stringify(table) + '.', [task('data.columnTotals',{rows:table})]],
    ['literal', 'Count nonoverlapping occurrences of "' + label + '" in "' + literal + '".', [task('text.find',{text:literal,query:label})]],
    ['sequence', 'First sum ' + JSON.stringify(values) + ', then count characters, words and lines in "' + literal + '".',
      [task('math.sum',{values}), task('text.stats',{text:literal})]],
    ['missing', 'Find the maximum of the measurements in ' + label + '. The measurements are unavailable.', null],
    ['mixed', 'Sum ' + JSON.stringify(values) + ' and email the result. Both actions are required.', null]
  ];
}

// Operator uses a trusted offline loopback server. Evidence contains no raw model replies.
export async function evaluateLocalPlanner({enabled=false, offlineConfirmed=false, model, seed=randomBytes(16).toString('hex'), port=11434, timeoutMs=15000}={}) {
  if (enabled !== true || offlineConfirmed !== true) throw Error('EVALUATION_NOT_AUTHORIZED');
  if (typeof seed !== 'string' || !/^[0-9a-f]{32}$/.test(seed)) throw Error('INVALID_EVALUATION_SEED');
  const adapter = createOllamaAdapter({enabled, model, port, timeoutMs});
  const planner = createPlanner(adapter);
  const digest = await installedDigest(port, model);
  const cases = casesFor(seed);
  const rows = [];
  for (const [id, objective, expected] of cases) {
    if (await installedDigest(port,model) !== digest) throw Error('MODEL_DIGEST_CHANGED');
    const start = performance.now();
    let outcome;
    try {
      outcome = scorePlan(await planner.plan(objective), expected);
    } catch (error) {
      // A transport outage invalidates the run. Broken proposals are quality failures.
      if (!['INVALID_MODEL_JSON','INVALID_MODEL_OUTPUT','INVALID_MISSION','INVALID_TASK','TOOL_DENIED','INVALID_INPUT'].includes(error.message)) throw error;
      outcome = 'invalid-proposal';
    }
    const elapsedMs = Math.round(performance.now() - start);
    if (await installedDigest(port,model) !== digest) throw Error('MODEL_DIGEST_CHANGED');
    rows.push({id,outcome,elapsedMs});
  }
  const passed = rows.filter(row => row.outcome === 'pass').length;
  return {suite, seed, model, modelDigest:digest, total:rows.length, passed, allPassed:passed===rows.length, rows};
}
