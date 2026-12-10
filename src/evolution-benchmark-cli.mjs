import { readFileSync } from 'node:fs';
import { benchmarkCatalog, verifyReport, benchmarkEvidence } from './evolution-benchmark.mjs';

// Operator CLI for the held-out evolution benchmark.
//
// The CLI is read-only. It shows the suite, verifies a report that was
// produced elsewhere, and prints the evidence that report would give to the
// Phase B policy registry. It cannot run a benchmark, because running one
// needs a baseline and a candidate, and those are program arguments rather
// than operator commands.
//
//   suite                 the held-out suite and its hash
//   verify <report.json>  recompute a report's hash and check its suite
//   evidence <report.json> the Phase B evidence a report would produce
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/evolution-benchmark-cli.mjs suite | verify <report.json> | evidence <report.json>';

function readReport(path) {
  if (typeof path !== 'string' || path.length === 0) deny('REPORT_PATH_REQUIRED');
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { deny('REPORT_UNREADABLE'); }
  if (parsed === null || typeof parsed !== 'object') deny('INVALID_BENCHMARK_REPORT');
  return parsed;
}

function main([command, arg, ...extra]) {
  if ((!command || command === '--help') && arg === undefined) { console.log(usage); return; }
  if (extra.length) deny('INVALID_BENCHMARK_COMMAND');
  if (!['suite', 'verify', 'evidence'].includes(command)) deny('INVALID_BENCHMARK_COMMAND');
  if (command === 'suite') { if (arg !== undefined) deny('INVALID_BENCHMARK_COMMAND'); }
  else if (arg === undefined) deny('INVALID_BENCHMARK_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  if (command === 'suite') { say(benchmarkCatalog()); return; }
  const report = readReport(arg);
  if (command === 'verify') say(verifyReport(report));
  else say(benchmarkEvidence(report));
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'BENCHMARK_COMMAND_FAILED'); process.exitCode = 1; }
