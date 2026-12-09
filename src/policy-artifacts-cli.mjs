import { openPolicyArtifacts, effectiveRetryPolicy } from './policy-artifacts.mjs';

// Operator CLI for the versioned policy artifact registry.
//
// The registry is where a self-improvement proposal becomes a policy. This
// surface only reads and repairs it: it never proposes on the operator's
// behalf, never activates anything and never guesses a review hash.
//
//   list                 every version and its state
//   active <kind>        the active artifact of a kind
//   events [limit]       the hash-chained policy event log
//   verify               recompute the chain
//   retry-policy         the effective retry policy, artifact or default
//
// The path comes from ETERNYX_POLICY_ARTIFACTS_PATH.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/policy-artifacts-cli.mjs list | active <kind> | events [limit] | verify | retry-policy';

function open() {
  const path = process.env.ETERNYX_POLICY_ARTIFACTS_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('POLICY_PATH_REQUIRED');
  return openPolicyArtifacts(path, { mode: 'offline-review', scope: { actor: 'local-operator', tenant: 'local' } });
}

function main([command, arg, ...extra]) {
  if ((!command || command === '--help') && arg === undefined) { console.log(usage); return; }
  if (extra.length) deny('INVALID_POLICY_COMMAND');
  if (!['list', 'active', 'events', 'verify', 'retry-policy'].includes(command)) deny('INVALID_POLICY_COMMAND');
  if (command === 'events') { if (arg !== undefined && !/^[0-9]{1,4}$/.test(arg)) deny('INVALID_POLICY_LIMIT'); }
  else if (command === 'active') { if (arg === undefined) deny('INVALID_POLICY_COMMAND'); }
  else if (arg !== undefined) deny('INVALID_POLICY_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  const store = open();
  try {
    if (command === 'list') say(store.list());
    else if (command === 'active') say(store.active(arg));
    else if (command === 'events') say(store.events(arg === undefined ? 50 : Number(arg)));
    else if (command === 'verify') say(store.verify());
    else say(effectiveRetryPolicy(store));
  } finally {
    store.close();
  }
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'POLICY_COMMAND_FAILED'); process.exitCode = 1; }
