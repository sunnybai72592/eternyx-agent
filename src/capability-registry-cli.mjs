import { openCapabilityRegistry } from './capability-registry.mjs';

// Operator CLI for the capability promotion registry.
//
// The registry records which capabilities may be used and under what bounds.
// This surface only reads it. It never proposes a promotion, never activates
// one and never demotes one: those are reviewed actions, and a review is a
// human act with a confirmation over a manifest hash, not a shell command.
//
//   levels           the current level of every capability
//   list             every promotion and its state
//   active <id>      the active promotion of one capability
//   events [limit]   the hash-chained registry log
//   verify           recompute the chain
//
// The path comes from ETERNYX_CAPABILITY_REGISTRY_PATH.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/capability-registry-cli.mjs levels | list | active <id> | events [limit] | verify';

function open() {
  const path = process.env.ETERNYX_CAPABILITY_REGISTRY_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('CAPABILITY_PATH_REQUIRED');
  return openCapabilityRegistry(path, { mode: 'offline-review', scope: { actor: 'local-operator', tenant: 'local' } });
}

function main([command, arg, ...extra]) {
  if ((!command || command === '--help') && arg === undefined) { console.log(usage); return; }
  if (extra.length) deny('INVALID_CAPABILITY_COMMAND');
  if (!['levels', 'list', 'active', 'events', 'verify'].includes(command)) deny('INVALID_CAPABILITY_COMMAND');
  if (command === 'events') { if (arg !== undefined && !/^[0-9]{1,4}$/.test(arg)) deny('INVALID_CAPABILITY_LIMIT'); }
  else if (command === 'active') { if (arg === undefined) deny('INVALID_CAPABILITY_COMMAND'); }
  else if (arg !== undefined) deny('INVALID_CAPABILITY_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  const registry = open();
  try {
    if (command === 'levels') say(registry.currentLevels());
    else if (command === 'list') say(registry.list());
    else if (command === 'active') say(registry.active(arg));
    else if (command === 'events') say(registry.events(arg === undefined ? 50 : Number(arg)));
    else say(registry.verify());
  } finally {
    registry.close();
  }
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'CAPABILITY_COMMAND_FAILED'); process.exitCode = 1; }
