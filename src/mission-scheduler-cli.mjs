import {openDurableScheduler} from './durable-scheduler.mjs';

// Operator CLI for the durable mission scheduler ledger.
//
// The ledger is not a queue of its own: it is the shared truth about who may
// run what, for how long, and how many times. This CLI therefore exposes
// only what an operator may read or repair:
//
//   status        the work item counts and the due backlog
//   events        the hash-chained scheduler event log
//   dead-letters  the work that was written off, and why
//   verify        recompute the event chain
//   recover       fence out claims whose lease expired
//   reconciliation report ambiguous work and recorded recovery intents
//
// The CLI never admits work and never approves anything. The queues keep
// their own truth; this surface only reports and repairs the shared ledger.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/mission-scheduler-cli.mjs status | events [limit] | dead-letters | verify | recover | reconciliation';
const limit = value => {
  if (!/^[0-9]{1,4}$/.test(value)) deny('INVALID_SCHEDULER_LIMIT');
  return Number(value);
};

function open() {
  const path = process.env.ETERNYX_MISSION_SCHEDULER_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('SCHEDULER_PATH_REQUIRED');
  const scheduler = openDurableScheduler(path, { mode: 'local-rehearsal' });
  return scheduler;
}

function main([command, arg, ...extra]) {
  if ((!command || command === '--help') && arg === undefined) { console.log(usage); return; }
  if (extra.length) deny('INVALID_SCHEDULER_COMMAND');
  if (!['status', 'events', 'dead-letters', 'verify', 'recover', 'reconciliation'].includes(command)) deny('INVALID_SCHEDULER_COMMAND');
  if (command === 'events') { if (arg !== undefined && !/^[0-9]{1,4}$/.test(arg)) deny('INVALID_SCHEDULER_LIMIT'); }
  else if (arg !== undefined) deny('INVALID_SCHEDULER_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  const scheduler = open();
  try {
    if (command === 'status') say(scheduler.status());
    else if (command === 'events') say(scheduler.events(arg === undefined ? 50 : limit(arg)));
    else if (command === 'dead-letters') say(scheduler.deadLetters());
    else if (command === 'verify') say(scheduler.verify());
    else if (command === 'reconciliation') say(scheduler.reconciliationStatus());
    else say(scheduler.recoverExpired());
  } finally {
    scheduler.close();
  }
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'SCHEDULER_COMMAND_FAILED'); process.exitCode = 1; }
