import {readFileSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {createObjectiveVerifier,createToolEvidenceAdjudicator} from './objective-verifier.mjs';

// Operator CLI for whole-objective verification.
//
// The verifier needs two inputs: a recorded run (objective, receipts, final
// answer) and the reviewed acceptance criteria that define what "fulfilled"
// means. Both are local files. The CLI reads them, adjudicates and prints the
// verdict. It never runs a tool, never contacts a model and never approves
// anything: it reports what the recorded evidence supports.
//
//   node src/objective-verifier-cli.mjs verify --run <run.json> --criteria <criteria.json>
//
// The run file is a JSON object with `objective`, `receipts` and `final`.
// The criteria file is a JSON array of `{id, statement}` objects.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/objective-verifier-cli.mjs verify --run <run.json> --criteria <criteria.json>';

function readJson(path, code) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny(code);
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { deny(code); }
  try { return JSON.parse(text); } catch { deny(code); }
}

async function main(argv) {
  if (!argv.length || argv[0] === '--help') { console.log(usage); return; }
  if (argv[0] !== 'verify') deny('INVALID_VERIFIER_COMMAND');
  let run = null;
  let criteria = null;
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) deny('INVALID_VERIFIER_COMMAND');
    if (flag === '--run') run = value;
    else if (flag === '--criteria') criteria = value;
    else deny('INVALID_VERIFIER_COMMAND');
  }
  if (!run || !criteria) deny('INVALID_VERIFIER_COMMAND');
  const runRecord = readJson(run, 'INVALID_VERIFIER_RUN');
  const criteriaList = readJson(criteria, 'INVALID_VERIFIER_CRITERIA');
  if (!runRecord || typeof runRecord !== 'object' || Array.isArray(runRecord)) deny('INVALID_VERIFIER_RUN');
  if (!Array.isArray(criteriaList)) deny('INVALID_VERIFIER_CRITERIA');
  const verifier = createObjectiveVerifier({
    mode: 'offline-rehearsal',
    scope: { actor: 'local-operator', tenant: 'local' },
    adjudicator: createToolEvidenceAdjudicator()
  });
  const verdict = await verifier.verify({
    objective: runRecord.objective,
    criteria: criteriaList,
    receipts: Array.isArray(runRecord.receipts) ? runRecord.receipts : [],
    final: runRecord.final ?? null
  });
  say(verdict);
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'VERIFIER_COMMAND_FAILED'); process.exitCode = 1; }
