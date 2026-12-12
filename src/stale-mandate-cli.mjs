import { openAutonomySupervisor } from './autonomy-supervisor.mjs';
import { openMandateLedger } from './mandate-ledger.mjs';
import { openEscalationSurface } from './escalation-surface.mjs';
import { openStaleMandateSurface, RE_ENGAGEMENT_CONSENT, RE_ENGAGEMENT_DECISIONS } from './stale-mandate.mjs';

// Operator CLI for the stale mandate watcher.
//
// The watcher watches; this CLI lets a human look at what it has noticed and
// answer what it asked. It opens the three recorded stores it reads from and
// passes them in already open — it never opens, writes or repairs a
// supervisor, a ledger or an escalation.
//
//   assess
//   engage <mandateId>
//   list [--state open|acknowledged|resolved]
//   pending
//   acknowledge <id> --by <actor> --note <text>
//   resolve <id> <continue|narrow|stop> --by <actor> --note <text>
//
// The paths come from the environment:
//
//   ETERNYX_STALE_MANDATE_PATH          the watcher's own store
//   ETERNYX_AUTONOMY_SUPERVISOR_PATH     the supervisor it reads
//   ETERNYX_MANDATE_LEDGER_PATH          the ledger it reads
//   ETERNYX_ESCALATION_SURFACE_PATH      the escalation surface it reads
//   ETERNYX_STALE_MANDATE_KEY            the operator key
//   ETERNYX_QUIET_WINDOW_MS              the quiet window
//   ETERNYX_SCOPE_ACTOR, ETERNYX_SCOPE_TENANT
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/stale-mandate-cli.mjs assess | engage <mandateId> | list [--state <state>] | pending | acknowledge <id> --by <actor> --note <text> | resolve <id> <decision> --by <actor> --note <text>';

function env(name) {
  const value = process.env[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function scope() {
  return { actor: env('ETERNYX_SCOPE_ACTOR') ?? 'local-operator', tenant: env('ETERNYX_SCOPE_TENANT') ?? 'local' };
}

function operatorKey() {
  const key = env('ETERNYX_STALE_MANDATE_KEY');
  return key === null ? null : key;
}

function quietWindowMs() {
  const raw = env('ETERNYX_QUIET_WINDOW_MS');
  if (raw === null) return 60000;
  if (!/^[0-9]{4,8}$/.test(raw)) deny('INVALID_STALE_MANDATE_CONFIG');
  return Number(raw);
}

// The three stores the watcher reads, opened here and handed in already
// open. They are closed by the caller of this function.
function openSources() {
  const supervisorPath = env('ETERNYX_AUTONOMY_SUPERVISOR_PATH');
  const ledgerPath = env('ETERNYX_MANDATE_LEDGER_PATH');
  const escalationPath = env('ETERNYX_ESCALATION_SURFACE_PATH');
  if (supervisorPath === null || ledgerPath === null || escalationPath === null) deny('STALE_MANDATE_SOURCE_PATHS_REQUIRED');
  const owner = scope();
  const supervisor = openAutonomySupervisor(supervisorPath, { mode: 'local-rehearsal', scope: owner });
  let ledger = null, escalations = null;
  try {
    ledger = openMandateLedger(ledgerPath, { mode: 'local-rehearsal', scope: owner });
    escalations = openEscalationSurface(escalationPath, { mode: 'local-rehearsal', scope: owner });
  } catch (error) {
    try { supervisor.close(); } catch { /* closed with the failed open */ }
    if (ledger) { try { ledger.close(); } catch { /* closed with the failed open */ } }
    throw error;
  }
  return { supervisor, ledger, escalations, close: () => { supervisor.close(); ledger.close(); escalations.close(); } };
}

function openWatcher(sources) {
  const path = env('ETERNYX_STALE_MANDATE_PATH');
  if (path === null) deny('STALE_MANDATE_PATH_REQUIRED');
  return openStaleMandateSurface(path, {
    mode: 'local-rehearsal',
    scope: scope(),
    quietWindowMs: quietWindowMs(),
    operatorKey: operatorKey(),
    sources: { supervisor: sources.supervisor, ledger: sources.ledger, escalations: sources.escalations }
  });
}

function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) deny('INVALID_STALE_MANDATE_COMMAND');
    const key = a.slice(2);
    if (!['by', 'note', 'state'].includes(key)) deny('INVALID_STALE_MANDATE_COMMAND');
    if (out[key] !== undefined) deny('INVALID_STALE_MANDATE_COMMAND');
    out[key] = argv[++i];
    if (out[key] === undefined) deny('INVALID_STALE_MANDATE_COMMAND');
  }
  return out;
}

function withWatcher(fn) {
  const sources = openSources();
  let watcher = null;
  try {
    watcher = openWatcher(sources);
    return fn(watcher);
  } finally {
    if (watcher) { try { watcher.close(); } catch { /* closed with the command */ } }
    sources.close();
  }
}

function main(argv) {
  const command = argv[0];
  if (!command || command === '--help') { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);
  const rest = argv.slice(1);

  if (command === 'assess') {
    if (rest.length) deny('INVALID_STALE_MANDATE_COMMAND');
    withWatcher(watcher => say(watcher.assess()));
    return;
  }
  if (command === 'engage') {
    if (rest.length !== 1 || rest[0].startsWith('--')) deny('INVALID_STALE_MANDATE_COMMAND');
    withWatcher(watcher => say(watcher.engage({ consent: RE_ENGAGEMENT_CONSENT, mandateId: rest[0] })));
    return;
  }
  if (command === 'list') {
    const f = flags(rest);
    if (Object.keys(f).some(key => key !== 'state')) deny('INVALID_STALE_MANDATE_COMMAND');
    withWatcher(watcher => say(watcher.list(f.state === undefined ? {} : { state: f.state })));
    return;
  }
  if (command === 'pending') {
    if (rest.length) deny('INVALID_STALE_MANDATE_COMMAND');
    withWatcher(watcher => say(watcher.pending()));
    return;
  }
  if (command === 'acknowledge') {
    if (rest.length !== 1 || rest[0].startsWith('--')) deny('INVALID_STALE_MANDATE_COMMAND');
    const f = flags(rest.slice(1));
    if (!f.by || !f.note || f.state) deny('INVALID_STALE_MANDATE_COMMAND');
    withWatcher(watcher => say(watcher.acknowledge(rest[0], f.by, f.note, operatorKey())));
    return;
  }
  if (command === 'resolve') {
    if (rest.length !== 3 || rest[0].startsWith('--')) deny('INVALID_STALE_MANDATE_COMMAND');
    if (!RE_ENGAGEMENT_DECISIONS.includes(rest[1])) deny('INVALID_STALE_MANDATE_COMMAND');
    const f = flags(rest.slice(2));
    if (!f.by || !f.note || f.state) deny('INVALID_STALE_MANDATE_COMMAND');
    withWatcher(watcher => say(watcher.resolve({ id: rest[0], decision: rest[1], by: f.by, note: f.note, operatorKey: operatorKey() })));
    return;
  }
  deny('INVALID_STALE_MANDATE_COMMAND');
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'STALE_MANDATE_COMMAND_FAILED'); process.exitCode = 1; }
