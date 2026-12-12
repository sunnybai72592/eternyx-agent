// The nightly runner, as a command.
//
// A scheduler calls a command; it does not import a module. This is the
// command: it runs the suite, writes the report to the path it was given,
// prints one line of JSON, and exits with a code the scheduler can read.
//
// The report path comes from the argument or from the environment, and it has
// to be absolute: a relative path in a cron job is a path relative to
// whatever directory the scheduler happened to start in, and a report written
// somewhere nobody looks is worse than no report.
//
// What this does not close: the command is called by a scheduler, and nothing
// in this repository starts that scheduler, so a run that did not happen leaves
// no trace here; the exit code is a convention the scheduler has to agree
// with, and a scheduler that ignores it will not notice a failed run; the
// report is a local file and nothing reads it on this host; this is a local
// rehearsal with one SQLite file in one process, with no network partition and
// no hosted surface; and no model was called, no hosted candidate was run and
// no external channel was contacted.
import { resolve } from 'node:path';
import { runNightlyAssurance } from './assurance-schedule.mjs';

const USAGE = [
  'usage: node src/assurance-schedule-cli.mjs run --report <absolute path>',
  '',
  'The suite runs in a local rehearsal store, the report is written atomically',
  'to the path it is given, and the exit code is 0 when the suite passed and 1',
  'when it did not. No network path is used, no model is called and no external',
  'channel is contacted.'
].join('\n');

function parseArguments(argv) {
  const command = argv[0];
  if (command !== 'run') return { reportPath: null, usage: true };
  let reportPath = process.env.ETERNYX_ASSURANCE_REPORT_PATH ?? null;
  for (let index = 1; index < argv.length; index += 1) {
    if (argv[index] === '--report' && typeof argv[index + 1] === 'string') {
      reportPath = argv[index + 1];
      index += 1;
      continue;
    }
    return { reportPath: null, usage: true };
  }
  if (typeof reportPath !== 'string' || reportPath.length === 0) return { reportPath: null, usage: true };
  return { reportPath: resolve(reportPath), usage: false };
}

async function main() {
  const { reportPath, usage } = parseArguments(process.argv.slice(2));
  if (usage) {
    process.stdout.write(USAGE + '\n');
    return 2;
  }
  const report = await runNightlyAssurance({ reportPath });
  process.stdout.write(JSON.stringify({
    schema: report.schema,
    state: report.state,
    checks: report.checks,
    reportPath
  }) + '\n');
  return report.state === 'passed' ? 0 : 1;
}

main().then(code => {
  process.exitCode = code;
}).catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(JSON.stringify({ schema: 'eternyx-assurance-schedule-run-v1', state: 'refused', reason: message }) + '\n');
  process.exitCode = 2;
});
