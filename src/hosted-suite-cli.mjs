#!/usr/bin/env node
// Operator entry point for the hosted suite.
//
// It runs the five hosted drills against the connection in the operator
// environment and prints one report. Two targets are supported:
//
//   * `npm run hosted:suite` runs against DATABASE_URL, the managed rehearsal
//     database, and reports the rehearsal target;
//   * `npm run hosted:suite:canonical` runs against the canonical project
//     (SUPABASE_DATABASE_URL_POOLED or SUPABASE_DATABASE_URL) and reports the
//     canonical target, so the same contract is proved on the deployment the
//     system ships on.
//
// With no connection it prints a skipped report and exits zero, because a
// suite that did not run is not a failure and it is not a pass either. The
// connection is never printed: the report names the endpoint and the project
// reference only.

import { runHostedSuite } from './hosted-suite-drill.mjs';

const canonical = process.argv.includes('--canonical');
const databaseUrl = canonical
  ? (process.env.SUPABASE_DATABASE_URL_POOLED || process.env.SUPABASE_DATABASE_URL || null)
  : (process.env.DATABASE_URL || null);
const target = canonical ? 'supabase' : 'rehearsal';

if (typeof databaseUrl !== 'string' || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-hosted-suite-v1',
    state: 'skipped',
    reason: canonical ? 'NO_CANONICAL_CONNECTION' : 'NO_HOSTED_CONNECTION',
    target: null,
    hostedVerified: false,
    whatThisDoesNotClose: 'What this does not close: no hosted connection was supplied, so no hosted drill ran. A skipped suite closes no limitation and upholds no capability.'
  }, null, 2) + '\n');
} else {
  const report = await runHostedSuite({ databaseUrl, target });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.state === 'failed') process.exitCode = 1;
}
