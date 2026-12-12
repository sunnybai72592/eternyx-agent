// The nightly runner.
//
// The roadmap says the quality moat is a schedule, and for a long time this
// repository had no schedule at all: the suite ran when somebody ran it, and
// the published limitation said so. That was honest and it was incomplete.
//
// This module is the part a scheduler can call. It runs the suite in a local
// rehearsal store, writes a report to a path the caller names, and tells the
// caller the truth about what happened. It is designed to be called by cron,
// by a systemd timer, or by a hosted workflow, and it is designed to be called
// repeatedly: the report is written atomically, so a reader never sees half a
// report, and a run that fails still writes a report — a failing run that
// leaves nothing behind is the failure a scheduler cannot see.
//
// The runner does not pretend to be more than it is. It contacts nothing: no
// hosted model, no external channel, no network partition, one SQLite file
// in one process. The report says so, in the evidence, every time.
//
// What this does not close, and it is in the evidence as well: the schedule
// belongs to the host that calls it, so it can be delayed, throttled, paused
// or switched off, and a run that did not happen leaves no trace that this
// repository can see — the report is only written when the runner is actually
// invoked; the report says what the suite did and what it did not do, and it
// does not say what happened in between two runs, because nothing is
// watching in between; the scope is a caller-supplied label and not an
// authenticated person, so the run is attributed to a label rather than to a
// person; this is a local rehearsal with one SQLite file in one process, with
// no network partition and no hosted surface; and no model was called, no
// hosted candidate was run and no external channel was contacted.
import { mkdtempSync, rmSync, writeFileSync, renameSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAssuranceLedger } from './assurance-registry.mjs';
import { assuranceSuite } from './assurance-suite.mjs';
import { assuranceClaims } from './assurance-claims.mjs';
import { assuranceObjectiveClaims } from './assurance-objectives.mjs';

export const SCHEDULE_SCHEMA = 'eternyx-assurance-schedule-v1';

// The root of this repository.
export const REPOSITORY_ROOT = fileURLToPath(new URL('../', import.meta.url));

const deny = code => { throw Error(code); };

// The report.
//
// It is written to a temporary file beside the report and then renamed into
// place, so a reader that arrives mid-run reads the previous report rather
// than a half-written one.
function writeReportAtomically(reportPath, report) {
  if (typeof reportPath !== 'string' || reportPath.length === 0) deny('INVALID_REPORT_PATH');
  if (!isAbsolute(reportPath)) deny('INVALID_REPORT_PATH');
  try {
    if (statSync(reportPath).isDirectory()) deny('INVALID_REPORT_PATH');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  mkdirSync(dirname(reportPath), { recursive: true });
  const temporary = reportPath + '.tmp-' + process.pid;
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n');
  renameSync(temporary, reportPath);
}

// Run the suite and write the report.
//
// The report is written whether the suite passed or failed: a failing run
// that leaves no report is a failure the scheduler cannot read.
export async function runNightlyAssurance({
  reportPath,
  root = REPOSITORY_ROOT,
  scope = { actor: 'nightly-scheduler', tenant: 'local' },
  checks = null,
  claims = null,
  objectives = null
} = {}) {
  if (typeof reportPath !== 'string' || reportPath.length === 0) deny('INVALID_REPORT_PATH');
  if (!isAbsolute(reportPath)) deny('INVALID_REPORT_PATH');
  const store = mkdtempSync(join(tmpdir(), 'eternyx-assurance-nightly-'));
  const clock = { t: 1700000000000 };
  const now = () => clock.t;
  let ledger = null;
  let run = null;
  try {
    ledger = openAssuranceLedger(join(store, 'assurance.db'), {
      mode: 'local-rehearsal',
      scope,
      clock: now,
      checks: checks ?? assuranceSuite({ root }),
      claims: claims ?? assuranceClaims(),
      objectives: objectives ?? assuranceObjectiveClaims()
    });
    run = await ledger.run();
  } finally {
    if (ledger) ledger.close();
    rmSync(store, { recursive: true, force: true });
  }
  const results = run.results ?? [];
  const failed = results.filter(result => result.state === 'failed');
  const skipped = results.filter(result => result.state === 'skipped');
  const passed = results.filter(result => result.state === 'passed');
  const report = {
    schema: SCHEDULE_SCHEMA,
    state: failed.length === 0 ? 'passed' : 'failed',
    checks: {
      total: results.length,
      passed: passed.length,
      failed: failed.length,
      skipped: skipped.length
    },
    failures: failed.map(result => ({ id: result.id, detail: result.detail })),
    evidence: {
      assuranceExercised: true,
      scheduleInvokedByThisRepository: false,
      scheduleInvokedByTheCaller: true,
      driftMeasured: false,
      verdictDriftMeasured: true,
      modelCalls: 0,
      worldChecked: false,
      externalChannelContacted: false,
      hostedVerified: false,
      localRehearsal: true,
      scopeIsACallerSuppliedLabel: true
    }
  };
  writeReportAtomically(reportPath, report);
  return report;
}
