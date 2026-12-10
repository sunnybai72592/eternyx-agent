import { openAutonomySupervisor } from './autonomy-supervisor.mjs';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// Operator CLI for the continuous autonomy supervisor.
//
// A mandate is a reviewed, bounded permission to act unattended. This
// surface installs one, approves one, lists them, reads the event chain and
// checks it. It never runs a cycle: an unattended cycle is driven by the
// supervisor itself against the durable scheduler, not by an operator at a
// terminal.
//
//   install --mandate <mandate.json> --principal <principal.json>
//   approve --id <id> --review-hash <hash> --confirmation "APPROVE <hash>"
//   list
//   active
//   events [limit]
//   verify
//
// The path comes from ETERNYX_AUTONOMY_SUPERVISOR_PATH.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/autonomy-supervisor-cli.mjs install --mandate <mandate.json> --principal <principal.json> | approve --id <id> --review-hash <hash> --confirmation "APPROVE <hash>" | list | active | events [limit] | verify';

function readJson(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_SUPERVISOR_FILE');
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { deny('INVALID_SUPERVISOR_FILE'); }
}

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) deny('INVALID_SUPERVISOR_COMMAND');
    const key = a.slice(2);
    if (!['mandate', 'principal', 'id', 'review-hash', 'confirmation'].includes(key)) deny('INVALID_SUPERVISOR_COMMAND');
    if (out[key] !== undefined) deny('INVALID_SUPERVISOR_COMMAND');
    out[key] = argv[++i];
    if (out[key] === undefined) deny('INVALID_SUPERVISOR_COMMAND');
  }
  return out;
}

function open() {
  const path = process.env.ETERNYX_AUTONOMY_SUPERVISOR_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('SUPERVISOR_PATH_REQUIRED');
  return openAutonomySupervisor(path, { mode: 'local-rehearsal', scope: { actor: 'local-operator', tenant: 'local' } });
}

function main(argv) {
  const command = argv[0];
  if (!command || command === '--help') { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);
  const rest = argv.slice(1);

  if (command === 'install') {
    const f = flags(rest);
    if (!f.mandate || !f.principal || f.id || f['review-hash'] || f.confirmation) deny('INVALID_SUPERVISOR_COMMAND');
    const supervisor = open();
    try { say(supervisor.install({ mandate: readJson(f.mandate), principal: readJson(f.principal) })); } finally { supervisor.close(); }
    return;
  }
  if (command === 'approve') {
    const f = flags(rest);
    if (!f.id || !f['review-hash'] || !f.confirmation || f.mandate || f.principal) deny('INVALID_SUPERVISOR_COMMAND');
    const supervisor = open();
    try { say(supervisor.approve({ id: f.id, reviewHash: f['review-hash'], confirmation: f.confirmation })); } finally { supervisor.close(); }
    return;
  }
  if (command === 'list') {
    if (rest.length) deny('INVALID_SUPERVISOR_COMMAND');
    const supervisor = open();
    try { say(supervisor.list()); } finally { supervisor.close(); }
    return;
  }
  if (command === 'active') {
    if (rest.length) deny('INVALID_SUPERVISOR_COMMAND');
    const supervisor = open();
    try { say(supervisor.active()); } finally { supervisor.close(); }
    return;
  }
  if (command === 'events') {
    if (rest.length > 1 || (rest.length === 1 && !/^[0-9]{1,4}$/.test(rest[0]))) deny('INVALID_SUPERVISOR_COMMAND');
    const supervisor = open();
    try { say(supervisor.events(rest.length ? Number(rest[0]) : 50)); } finally { supervisor.close(); }
    return;
  }
  if (command === 'verify') {
    if (rest.length) deny('INVALID_SUPERVISOR_COMMAND');
    const supervisor = open();
    try { say(supervisor.verify()); } finally { supervisor.close(); }
    return;
  }
  deny('INVALID_SUPERVISOR_COMMAND');
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'SUPERVISOR_COMMAND_FAILED'); process.exitCode = 1; }
