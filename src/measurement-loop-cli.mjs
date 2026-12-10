import { openMeasurementLoop } from './measurement-loop.mjs';

// Operator CLI for the measurement loop.
//
//   sweep   refresh every objective once, now, and report what was recorded
//   run     refresh every objective on an interval, a bounded number of
//           times, and report every sweep
//
// The stores are named by the environment:
//
//   ETERNYX_QUEUE_PATH              the durable objective queue
//   ETERNYX_INFERENCE_GATEWAY_PATH  the inference gateway
//   ETERNYX_HOSTED_LEASE_PATH       the hosted lease
//   ETERNYX_AUDIT_CHAIN_PATH        the audit chain
//   ETERNYX_COST_LEDGER_PATH        the cost ledger
//   ETERNYX_OBSERVABILITY_PATH      the observability store
//
// The audit chain needs its signing key to be read. The key comes from
// ETERNYX_AUDIT_KEY when it is present, as a hexadecimal string.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/measurement-loop-cli.mjs sweep | run [--interval <ms>] [--count <n>]';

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

function options(rest) {
  let intervalMs = 60000;
  let count = 1;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (flag === '--interval') {
      intervalMs = Number(value);
      index += 1;
    } else if (flag === '--count') {
      count = Number(value);
      index += 1;
    } else {
      deny('INVALID_MEASUREMENT_OPTION');
    }
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 86400000) deny('INVALID_MEASUREMENT_INTERVAL');
  if (!Number.isSafeInteger(count) || count < 1 || count > 1000000) deny('INVALID_MEASUREMENT_SWEEPS');
  return { intervalMs, count };
}

async function main([command, ...rest]) {
  if (!command || command === '--help') { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);
  const loop = openMeasurementLoop({ env: process.env, scope: scope(), key: auditKey() });
  if (command === 'sweep') {
    if (rest.length) deny('INVALID_MEASUREMENT_OPTION');
    say(await loop.sweep());
    return;
  }
  if (command === 'run') {
    const { intervalMs, count } = options(rest);
    const bounded = openMeasurementLoop({ env: process.env, scope: scope(), key: auditKey(), intervalMs });
    say(await bounded.run({ count }));
    return;
  }
  deny('INVALID_MEASUREMENT_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'MEASUREMENT_LOOP_COMMAND_FAILED'); process.exitCode = 1; }
