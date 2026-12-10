import { openInferenceGateway } from './inference-gateway.mjs';

// Operator CLI for the governed inference gateway.
//
// This surface reads the gateway. It never registers a transport, never
// changes a route, never dispatches a model call and never relaxes a
// budget: those are reviewed actions taken by the runtime, not by a shell.
//
//   status          transports, routes, spend and the daily ceiling
//   calls [limit]   the recorded calls, newest first
//   events [limit]  the hash-chained gateway log
//   verify          recompute the chain
//
// The path comes from ETERNYX_INFERENCE_GATEWAY_PATH.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/inference-gateway-cli.mjs status | calls [limit] | events [limit] | verify';

function open() {
  const path = process.env.ETERNYX_INFERENCE_GATEWAY_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('GATEWAY_PATH_REQUIRED');
  return openInferenceGateway(path, { mode: 'offline-review', scope: { actor: 'local-operator', tenant: 'local' } });
}

function main([command, arg, ...extra]) {
  if ((!command || command === '--help') && arg === undefined) { console.log(usage); return; }
  if (extra.length) deny('INVALID_GATEWAY_COMMAND');
  if (!['status', 'calls', 'events', 'verify'].includes(command)) deny('INVALID_GATEWAY_COMMAND');
  if (command === 'status' || command === 'verify') { if (arg !== undefined) deny('INVALID_GATEWAY_COMMAND'); }
  else if (arg !== undefined && !/^[0-9]{1,4}$/.test(arg)) deny('INVALID_GATEWAY_LIMIT');
  if (process.platform !== 'win32') process.umask(0o077);
  const gateway = open();
  try {
    if (command === 'status') say(gateway.status());
    else if (command === 'calls') say(gateway.calls(arg === undefined ? 50 : Number(arg)));
    else if (command === 'events') say(gateway.events(arg === undefined ? 50 : Number(arg)));
    else say(gateway.verify());
  } finally {
    gateway.close();
  }
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'GATEWAY_COMMAND_FAILED'); process.exitCode = 1; }
