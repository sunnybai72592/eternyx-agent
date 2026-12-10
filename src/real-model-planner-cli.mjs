// Operator CLI for the real-model planner run.
//
// This surface reaches a model server. It asks for nothing more than the
// operator's confirmation, and it says plainly which model answered and
// whether that model was a hosted one.
//
//   run --model <name> --confirm
//
// The model may also be named by ETERNYX_MODEL, and the confirmation may be
// given by ETERNYX_ACCEPT_REAL_MODEL=I_CONFIRM_OFFLINE_REAL_MODEL_RUN.
//
// A run that is not confirmed is refused rather than quietly skipped, so a
// script that expects a real model cannot silently get a fixture.
import { runRealModelPlanner } from './real-model-planner.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/real-model-planner-cli.mjs run --model <name> --confirm';

function main(argv) {
  if (argv.length === 0 || argv[0] === '--help') { console.log(usage); return; }
  if (argv[0] !== 'run') deny('INVALID_REAL_MODEL_COMMAND');
  let model = process.env.ETERNYX_MODEL;
  let confirmed = process.env.ETERNYX_ACCEPT_REAL_MODEL === 'I_CONFIRM_OFFLINE_REAL_MODEL_RUN';
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--model') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.length === 0) deny('INVALID_LOCAL_MODEL');
      model = value;
      i++;
      continue;
    }
    if (argv[i] === '--confirm') { confirmed = true; continue; }
    deny('INVALID_REAL_MODEL_COMMAND');
  }
  if (typeof model !== 'string' || model.length === 0) deny('INVALID_LOCAL_MODEL');
  if (!confirmed) deny('REAL_MODEL_NOT_CONFIRMED');
  return runRealModelPlanner({ model, confirmed: true });
}

try {
  const report = await main(process.argv.slice(2));
  if (report) {
    say(report);
    if (!report.passed) process.exitCode = 1;
  }
} catch (e) {
  console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'REAL_MODEL_COMMAND_FAILED');
  process.exitCode = 1;
}
