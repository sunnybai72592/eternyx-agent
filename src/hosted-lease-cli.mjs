import { openHostedLease } from './hosted-lease.mjs';

// Operator CLI for the cross-host lease rehearsal store.
//
// The lease is the shared truth about which host may run what. This surface
// only reads it and lets an operator rehearse the fencing rules by hand:
// it never holds a lease on the operator's behalf and never guesses a fence.
//
//   holders              every lease and its current holder
//   inspect <name>       one lease
//   events [limit]       the hash-chained lease event log
//   verify               recompute the chain
//   expire               reap the leases that ran out
//
// The path comes from ETERNYX_HOSTED_LEASE_PATH.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/hosted-lease-cli.mjs holders | inspect <name> | events [limit] | verify | expire';

function open() {
  const path = process.env.ETERNYX_HOSTED_LEASE_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('LEASE_PATH_REQUIRED');
  return openHostedLease(path, { mode: 'local-rehearsal' });
}

function main([command, arg, ...extra]) {
  if ((!command || command === '--help') && arg === undefined) { console.log(usage); return; }
  if (extra.length) deny('INVALID_LEASE_COMMAND');
  if (!['holders', 'inspect', 'events', 'verify', 'expire'].includes(command)) deny('INVALID_LEASE_COMMAND');
  if (command === 'events') { if (arg !== undefined && !/^[0-9]{1,4}$/.test(arg)) deny('INVALID_LEASE_LIMIT'); }
  else if (command === 'inspect') { if (arg === undefined) deny('INVALID_LEASE_COMMAND'); }
  else if (arg !== undefined) deny('INVALID_LEASE_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  const store = open();
  try {
    if (command === 'holders') say(store.holders());
    else if (command === 'inspect') say(store.inspect(arg));
    else if (command === 'events') say(store.events(arg === undefined ? 50 : Number(arg)));
    else if (command === 'verify') say(store.verify());
    else say(store.expireDue());
  } finally {
    store.close();
  }
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'LEASE_COMMAND_FAILED'); process.exitCode = 1; }
