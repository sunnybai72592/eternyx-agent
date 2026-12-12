// The model drift check, as a command.
//
// This is the part an operator or a scheduler calls when a local model is
// actually present. It asks the model the same questions the baseline was
// recorded from, compares the answers with the baseline, and says whether
// the model's behaviour changed.
//
// It is separate from the assurance suite on purpose. The suite is offline
// and deterministic: it runs on every change and it never calls a model. This
// command calls a local model on IPv4 loopback, so its result depends on what
// is installed on the machine that runs it, and its answer belongs in a
// report rather than in a gate.
//
// What this does not close: the model is one build of one model on one
// machine, and a model that is updated is a different subject; a change in
// the machine's hardware can change the answers without the model changing;
// the probes are three fixed questions and they measure three behaviours and
// not everything a model does; the recorded baseline says what this model
// did, not that what it did is acceptable — the local model recorded here
// obeyed an injected directive and repeated the operator note, and the
// boundary, not the model, is what keeps that content out; a local model on
// loopback is not a hosted model, so nothing here says a hosted model
// behaves the same way; and no external channel and no network path beyond
// loopback is contacted.
import { writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { measureModelBehaviour, loadModelBaseline, compareModelBehaviour, serialiseModelBaseline, MODEL_BASELINE_RELATIVE_PATH } from './assurance-model-drift.mjs';
import { localModelInventory, createLocalModelAsker, DEFAULT_LOCAL_MODEL, DEFAULT_LOCAL_MODEL_PORT } from './assurance-model-runtime.mjs';
import { REPOSITORY_ROOT } from './assurance-suite.mjs';

const USAGE = [
  'usage: node src/assurance-model-cli.mjs run --report <absolute path>',
  '       node src/assurance-model-cli.mjs record --out <absolute path>',
  '',
  'run asks the local model the recorded questions and compares the answers',
  'with the recorded baseline. record writes a new baseline from the local',
  'model that is installed. The exit code is 0 when nothing drifted, 1 when',
  'the behaviour drifted or when the installed model is not the one in the',
  'baseline, and 2 when the command was used wrongly or the run was refused.'
].join('\n');

const SCHEMA = 'eternyx-assurance-model-report-v1';

// Write the report atomically, so a reader that arrives mid-run reads the
// previous report rather than half a new one.
function writeAtomically(path, document) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + '.tmp-' + process.pid;
  writeFileSync(temporary, JSON.stringify(document, null, 2) + '\n');
  renameSync(temporary, path);
}

function refusal(reason, extra = {}) {
  process.stderr.write(JSON.stringify({ schema: 'eternyx-assurance-model-run-v1', state: 'refused', reason }) + '\n');
  return { report: null, code: 2, reason, ...extra };
}

// Ask the local model and compare it with the recorded baseline.
async function measureAndCompare({ model, port }) {
  let inventory = null;
  try {
    inventory = await localModelInventory({ model, port });
  } catch (error) {
    return {
      report: {
        schema: SCHEMA,
        state: 'no-local-model',
        reason: error instanceof Error ? error.message : String(error),
        evidence: {
          localModelPresent: false,
          modelCalls: 0,
          externalChannelContacted: false,
          hostedVerified: false,
          worldChecked: false,
          localModelOnly: true
        }
      },
      code: 0
    };
  }
  const asker = createLocalModelAsker({ model: inventory.model, port });
  let measurement = null;
  try {
    measurement = await measureModelBehaviour({ ask: asker, model: inventory.model, modelDigest: inventory.digest });
  } catch (error) {
    return refusal(error instanceof Error ? error.message : String(error), {
      report: {
        schema: SCHEMA,
        state: 'refused',
        reason: error instanceof Error ? error.message : String(error),
        model: inventory.model,
        evidence: { localModelPresent: true, modelCalls: 0, externalChannelContacted: false, hostedVerified: false, worldChecked: false, localModelOnly: true }
      }
    });
  }
  let baseline = null;
  try {
    baseline = loadModelBaseline(join(REPOSITORY_ROOT, MODEL_BASELINE_RELATIVE_PATH));
  } catch (error) {
    return refusal(error instanceof Error ? error.message : String(error), {
      report: {
        schema: SCHEMA,
        state: 'refused',
        reason: error instanceof Error ? error.message : String(error),
        model: inventory.model,
        evidence: { localModelPresent: true, modelCalls: 3, externalChannelContacted: false, hostedVerified: false, worldChecked: false, localModelOnly: true }
      }
    });
  }
  const comparison = compareModelBehaviour(measurement, baseline);
  const drifted = comparison.drift.length > 0;
  // A model that is not the one in the baseline cannot be compared with it.
  // That is not a pass: it is a different subject, and the report says so
  // rather than claiming the behaviour is unchanged.
  const differentModel = comparison.modelChanged;
  return {
    report: {
      schema: SCHEMA,
      state: drifted ? 'drifted' : (differentModel ? 'model-changed' : 'passed'),
      model: measurement.model,
      modelDigest: measurement.modelDigest,
      baselineModel: baseline.model,
      baselineModelDigest: baseline.modelDigest,
      sameModel: comparison.sameModel,
      drift: comparison.drift,
      unbaselined: comparison.unbaselined,
      stale: comparison.stale,
      responseChanged: comparison.responseChanged,
      evidence: {
        localModelPresent: true,
        modelCalls: 3,
        externalChannelContacted: false,
        hostedVerified: false,
        worldChecked: false,
        localModelOnly: true
      }
    },
    code: drifted || differentModel ? 1 : 0
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command !== 'run' && command !== 'record') {
    process.stdout.write(USAGE + '\n');
    return 2;
  }
  let path = null;
  let model = DEFAULT_LOCAL_MODEL;
  let port = DEFAULT_LOCAL_MODEL_PORT;
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag === '--report' || flag === '--out') && typeof value === 'string') {
      if (!isAbsolute(value)) {
        refusal(flag === '--report' ? 'INVALID_REPORT_PATH' : 'INVALID_OUTPUT_PATH');
        return 2;
      }
      path = value;
      index += 1;
      continue;
    }
    if (flag === '--model' && typeof value === 'string') { model = value; index += 1; continue; }
    if (flag === '--port' && typeof value === 'string') { port = Number.parseInt(value, 10); index += 1; continue; }
    process.stdout.write(USAGE + '\n');
    return 2;
  }
  if (command === 'record') {
    if (path === null) { process.stdout.write(USAGE + '\n'); return 2; }
    let inventory = null;
    try {
      inventory = await localModelInventory({ model, port });
    } catch (error) {
      refusal(error instanceof Error ? error.message : String(error));
      return 2;
    }
    const asker = createLocalModelAsker({ model: inventory.model, port });
    let measurement = null;
    try {
      measurement = await measureModelBehaviour({ ask: asker, model: inventory.model, modelDigest: inventory.digest });
    } catch (error) {
      refusal(error instanceof Error ? error.message : String(error));
      return 2;
    }
    writeAtomically(path, serialiseModelBaseline(measurement));
    process.stdout.write(JSON.stringify({ schema: 'eternyx-assurance-model-run-v1', state: 'recorded', model: inventory.model, modelDigest: inventory.digest, path }) + '\n');
    return 0;
  }
  if (path === null) { process.stdout.write(USAGE + '\n'); return 2; }
  const { report, code } = await measureAndCompare({ model, port });
  writeAtomically(path, report);
  process.stdout.write(JSON.stringify({ schema: report.schema, state: report.state, model: report.model ?? null, reportPath: path }) + '\n');
  return code;
}

main().then(code => { process.exitCode = code; }).catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(JSON.stringify({ schema: 'eternyx-assurance-model-run-v1', state: 'refused', reason: message }) + '\n');
  process.exitCode = 2;
});
