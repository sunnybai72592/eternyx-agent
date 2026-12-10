import { openObjectiveRuntime } from './objective-runtime.mjs';

// Operator CLI for the long-horizon objective runtime.
//
// The CLI reads a run and its checkpoints. It never opens, commits, resumes,
// completes or abandons a run: those are reviewed actions, and a resume in
// particular needs the exact digest of the checkpoint it resumes from.
//
//   runs              every run and its state
//   state <runId>     the steps and the last checkpoint of a run
//   events [limit]    the hash-chained runtime log
//   verify            recompute the chain
//
// The path comes from ETERNYX_OBJECTIVE_RUNTIME_PATH.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/objective-runtime-cli.mjs runs | state <runId> | events [limit] | verify';

function open() {
  const path = process.env.ETERNYX_OBJECTIVE_RUNTIME_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('RUNTIME_PATH_REQUIRED');
  return openObjectiveRuntime(path, { mode: 'offline-review', scope: { actor: 'local-operator', tenant: 'local' } });
}

function main([command, arg, ...extra]) {
  if ((!command || command === '--help') && arg === undefined) { console.log(usage); return; }
  if (extra.length) deny('INVALID_RUNTIME_COMMAND');
  if (!['runs', 'state', 'events', 'verify'].includes(command)) deny('INVALID_RUNTIME_COMMAND');
  if (command === 'events') { if (arg !== undefined && !/^[0-9]{1,4}$/.test(arg)) deny('INVALID_RUNTIME_LIMIT'); }
  else if (command === 'state') { if (arg === undefined) deny('INVALID_RUNTIME_COMMAND'); }
  else if (arg !== undefined) deny('INVALID_RUNTIME_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  const runtime = open();
  try {
    if (command === 'runs') say(runtime.runs());
    else if (command === 'state') say(runtime.state(arg));
    else if (command === 'events') say(runtime.events(arg === undefined ? 50 : Number(arg)));
    else say(runtime.verify());
  } finally {
    runtime.close();
  }
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'RUNTIME_COMMAND_FAILED'); process.exitCode = 1; }
