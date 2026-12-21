import { openSystemTelemetry } from './system-telemetry.mjs';

// Operator CLI for the self-observability wiring.
//
//   measure   report every objective from the store that owns its facts,
//             without writing anything
//   record    report every objective and record the measured ones into the
//             observability store, then report what is on fire
//   status    report the objectives, the error budget and the alerts already
//             in the observability store
//
// The stores are named by the environment:
//
//   ETERNYX_QUEUE_PATH              the durable objective queue
//   ETERNYX_INFERENCE_GATEWAY_PATH  the inference gateway
//   ETERNYX_HOSTED_LEASE_PATH       the hosted lease
//   ETERNYX_AUDIT_CHAIN_PATH        the audit chain
//   ETERNYX_OBSERVABILITY_PATH      the observability store
//
// The audit chain needs its signing key to be read. The key comes from
// ETERNYX_AUDIT_KEY when it is present, as a hexadecimal string.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/system-telemetry-cli.mjs measure | record | status';

function auditKey() {
  const raw = process.env.ETERNYX_AUDIT_KEY;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (!/^[0-9a-fA-F]+$/.test(raw) || raw.length % 2 !== 0) deny('INVALID_AUDIT_KEY');
  return Buffer.from(raw, 'hex');
}

function scope() {
  return {
    actor: process.env.ETERNYX_SCOPE_ACTOR ?? 'local-operator',
    tenant: process.env.ETERNYX_SCOPE_TENANT ?? 'local'
  };
}

async function main([command, ...rest]) {
  if (!command || command === '--help') { console.log(usage); return; }
  if (rest.length) deny('INVALID_TELEMETRY_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  const telemetry = openSystemTelemetry({ env: process.env, scope: scope(), key: auditKey() });
  if (command === 'measure') { say(telemetry.measure()); return; }
  if (command === 'record') { say(await telemetry.record()); return; }
  if (command === 'status') {
    const { openObservability } = await import('./observability.mjs');
    const path = process.env.ETERNYX_OBSERVABILITY_PATH;
    if (typeof path !== 'string' || path.length === 0) deny('OBSERVABILITY_STORE_NOT_CONFIGURED');
    const observability = openObservability(path, { mode: 'offline-rehearsal', scope: scope() });
    try { say(observability.report()); } finally { observability.close(); }
    return;
  }
  deny('INVALID_TELEMETRY_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'TELEMETRY_COMMAND_FAILED'); process.exitCode = 1; }
