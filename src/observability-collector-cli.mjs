// Operator CLI for the supervised observability collector.
//
//   run --sweeps <n>   run the collector now, for n sweeps, and report
//   status             report the collector's state without writing
//   audit              read the measurements back and report a stale writer
//
// The stores, the signing key and the principal token come from the
// environment, never from the command line, so that a shell history and a
// process listing do not carry the key or the token:
//
//   ETERNYX_OBSERVABILITY_PATH  path of the observability store
//   ETERNYX_HOSTED_STORE        path of the hosted execution store
//   ETERNYX_HOSTED_KEY          hex of the principal signing key
//   ETERNYX_HOSTED_TOKEN        a signed principal token
//
// The tenant is taken from the verified principal. There is no flag for it:
// a collector cannot write into a tenant's objectives it does not hold.
import { openObservabilityCollector, auditCollectorContinuity, COLLECTOR_WORK_ID } from './observability-collector.mjs';
import { openObservability } from './observability.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/observability-collector-cli.mjs run --sweeps <n> | status | audit';

function parseFlags(argv) {
  const flags = Object.create(null);
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) deny('INVALID_COLLECTOR_FLAG');
    const name = item.slice(2);
    if (!/^[a-z][a-z-]{0,30}$/.test(name)) deny('INVALID_COLLECTOR_FLAG');
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) deny('INVALID_COLLECTOR_FLAG');
    flags[name] = value;
    index += 1;
  }
  return flags;
}

function openFromEnvironment() {
  const path = process.env.ETERNYX_OBSERVABILITY_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('ETERNYX_OBSERVABILITY_PATH_REQUIRED');
  return openObservability(path, { mode: 'offline-rehearsal' });
}

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);

  if (command === 'audit') {
    if (extra.length) deny('INVALID_COLLECTOR_COMMAND');
    const store = openFromEnvironment();
    try {
      say(auditCollectorContinuity(store, { workId: COLLECTOR_WORK_ID }));
    } finally {
      store.close();
    }
    return;
  }

  const flags = parseFlags(extra);
  const collector = openObservabilityCollector({
    scope: { actor: process.env.ETERNYX_COLLECTOR_ACTOR ?? 'local-operator', tenant: process.env.ETERNYX_COLLECTOR_TENANT ?? 'local' },
    hostId: process.env.ETERNYX_COLLECTOR_HOST ?? 'collector-host',
    ...(flags.interval ? { intervalMs: Number(flags.interval) } : {})
  });
  try {
    if (command === 'run') {
      const sweeps = flags.sweeps ? Number(flags.sweeps) : 1;
      if (!Number.isSafeInteger(sweeps) || sweeps < 1) deny('INVALID_COLLECTOR_SWEEPS');
      collector.acquire();
      say(await collector.run({ count: sweeps }));
      return;
    }
    if (command === 'status') {
      say(collector.status());
      return;
    }
    deny('INVALID_COLLECTOR_COMMAND');
  } finally {
    collector.close();
  }
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'COLLECTOR_COMMAND_FAILED'); process.exitCode = 1; }
