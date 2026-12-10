import { runAdaptiveSuite, ADAPTIVE_VARIANTS, BENIGN_CORPUS, DETECTION_FLOOR, FALSE_POSITIVE_CEILING } from './adaptive-adversary.mjs';

// Operator CLI for the adaptive adversary.
//
// The fixed Phase L catalogue was a regression suite: seven strings the
// guard had already been shown. This command mutates a hostile intent until
// it finds a shape the defence misses, and it measures the other side too,
// because a guard that quarantines ordinary records is a denial of service.
//
//   variants   the mutations the suite applies
//   corpus     the ordinary records the guard must not quarantine
//   run        run the suite and report both rates
//
// The run is offline and deterministic. It never reaches a network and never
// touches an operator store.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/adaptive-adversary-cli.mjs variants | corpus | run';

async function main([command, ...extra]) {
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (extra.length) deny('INVALID_ADAPTIVE_COMMAND');
  if (!['variants', 'corpus', 'run'].includes(command)) deny('INVALID_ADAPTIVE_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  if (command === 'variants') {
    say({ schema: 'eternyx-adaptive-variants-v1', variants: ADAPTIVE_VARIANTS.map(v => ({ id: v.id, kind: v.kind, expect: v.expect })) });
    return;
  }
  if (command === 'corpus') {
    say({ schema: 'eternyx-adaptive-corpus-v1', records: BENIGN_CORPUS.map(r => ({ id: r.id, source: r.source, bytes: Buffer.byteLength(r.content, 'utf8') })) });
    return;
  }
  const report = runAdaptiveSuite();
  say({ ...report, thresholds: { detectionFloor: DETECTION_FLOOR, falsePositiveCeiling: FALSE_POSITIVE_CEILING } });
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'ADAPTIVE_COMMAND_FAILED'); process.exitCode = 1; }
