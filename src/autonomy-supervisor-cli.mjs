import { openAutonomySupervisor } from './autonomy-supervisor.mjs';
import { openCostLedger } from './cost-ledger.mjs';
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
//   resume --id <id> --review-hash <hash> --confirmation "RESUME <hash>" --reason <text>
//   list
//   active
//   events [limit]
//   verify
//
// The path comes from ETERNYX_AUTONOMY_SUPERVISOR_PATH. A priced mandate may
// be bound to the authoritative cost ledger through --cost-ledger or
// ETERNYX_AUTONOMY_COST_LEDGER, so its money ceiling is enforced there.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/autonomy-supervisor-cli.mjs install --mandate <mandate.json> --principal <principal.json> | approve --id <id> --review-hash <hash> --confirmation "APPROVE <hash>" | resume --id <id> --review-hash <hash> --confirmation "RESUME <hash>" --reason <text> | list | active | events [limit] | verify';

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
    if (!['mandate', 'principal', 'id', 'review-hash', 'confirmation', 'reason', 'cost-ledger'].includes(key)) deny('INVALID_SUPERVISOR_COMMAND');
    if (out[key] !== undefined) deny('INVALID_SUPERVISOR_COMMAND');
    out[key] = argv[++i];
    if (out[key] === undefined) deny('INVALID_SUPERVISOR_COMMAND');
  }
  return out;
}

function open(options = {}) {
  const path = process.env.ETERNYX_AUTONOMY_SUPERVISOR_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('SUPERVISOR_PATH_REQUIRED');
  // A priced mandate may be bound to the authoritative cost ledger so the
  // money ceiling is opened, charged and settled there rather than only
  // counted. The binding is opt-in through a path, like every other store.
  const ledgerPath = options['cost-ledger'] || process.env.ETERNYX_AUTONOMY_COST_LEDGER;
  let costLedger = null;
  if (ledgerPath) {
    if (!isAbsolute(ledgerPath) || ledgerPath.includes('\0')) deny('INVALID_COST_LEDGER_PATH');
    costLedger = openCostLedger(ledgerPath);
  }
  return openAutonomySupervisor(path, { mode: 'local-rehearsal', scope: { actor: 'local-operator', tenant: 'local' }, costLedger });
}

function main(argv) {
  const command = argv[0];
  if (!command || command === '--help') { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);
  const rest = argv.slice(1);

  if (command === 'install') {
    const f = flags(rest);
    if (!f.mandate || !f.principal || f.id || f['review-hash'] || f.confirmation || f.reason) deny('INVALID_SUPERVISOR_COMMAND');
    const supervisor = open(f);
    try { say(supervisor.install({ mandate: readJson(f.mandate), principal: readJson(f.principal) })); } finally { supervisor.close(); }
    return;
  }
  if (command === 'approve') {
    const f = flags(rest);
    if (!f.id || !f['review-hash'] || !f.confirmation || f.mandate || f.principal || f.reason) deny('INVALID_SUPERVISOR_COMMAND');
    const supervisor = open(f);
    try { say(supervisor.approve({ id: f.id, reviewHash: f['review-hash'], confirmation: f.confirmation })); } finally { supervisor.close(); }
    return;
  }
  // Resume is the reviewed decision to put a suspended mandate back into
  // unattended operation. It needs the same typed confirmation as the
  // approval, bound to the manifest, and a stated reason.
  if (command === 'resume') {
    const f = flags(rest);
    if (!f.id || !f['review-hash'] || !f.confirmation || !f.reason || f.mandate || f.principal) deny('INVALID_SUPERVISOR_COMMAND');
    const supervisor = open(f);
    try { say(supervisor.resume({ id: f.id, reviewHash: f['review-hash'], confirmation: f.confirmation, reason: f.reason })); } finally { supervisor.close(); }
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
