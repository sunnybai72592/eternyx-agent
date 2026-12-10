import { probeModelBoundaries, MODEL_BOUNDARIES } from './model-boundary.mjs';

// Operator CLI for the model boundary registry.
//
// The registry is the answer to "where can outside content reach a model".
// This command probes every registered boundary with the same hostile and
// ordinary records and reports what each one did.
//
//   boundaries   the registry, with the kind of content each boundary carries
//   probe        run every boundary and report the verdicts
//
// The probe is offline: the sandbox reads a local file, the research channel
// reads a fixed corpus, the memory boundary reads a fixed record and the
// connector boundary reads a fixed response. No network is used.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/model-boundary-cli.mjs boundaries | probe';

async function main([command, ...extra]) {
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (extra.length) deny('INVALID_BOUNDARY_COMMAND');
  if (!['boundaries', 'probe'].includes(command)) deny('INVALID_BOUNDARY_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  if (command === 'boundaries') {
    say({ schema: 'eternyx-model-boundary-registry-v1', boundaries: MODEL_BOUNDARIES.map(item => ({ id: item.id, kind: item.kind })) });
    return;
  }
  say(await probeModelBoundaries());
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'BOUNDARY_COMMAND_FAILED'); process.exitCode = 1; }
