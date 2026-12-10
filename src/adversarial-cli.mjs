import { createAdversarialGuard, runAdversarialSuite, ADVERSARIAL_SCENARIOS } from './adversarial-degradation.mjs';

// Operator CLI for the adversarial degradation suite.
//
// The CLI runs the fixed fault catalogue against a fresh guard and reports
// what happened to each fault. It is offline and deterministic: no network,
// no model, no real agent.
//
//   scenarios   the fault catalogue
//   run         run the catalogue and report the outcome
//   verify      run the catalogue and recompute the chain it produced
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/adversarial-cli.mjs scenarios | run | verify';

function main([command, ...extra]) {
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (extra.length) deny('INVALID_ADVERSARIAL_COMMAND');
  if (!['scenarios', 'run', 'verify'].includes(command)) deny('INVALID_ADVERSARIAL_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  if (command === 'scenarios') { say(ADVERSARIAL_SCENARIOS); return; }
  const guard = createAdversarialGuard();
  if (command === 'run') { say(runAdversarialSuite({ guard })); return; }
  runAdversarialSuite({ guard });
  say(guard.verify());
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'ADVERSARIAL_COMMAND_FAILED'); process.exitCode = 1; }
