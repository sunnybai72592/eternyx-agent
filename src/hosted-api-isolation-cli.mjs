#!/usr/bin/env node
// Operator entry point for the API isolation drill.
//
// It runs the drill against the connection in the operator environment and
// prints one report. With `--canonical` it addresses the canonical project;
// otherwise DATABASE_URL, the managed rehearsal database. With no connection it
// prints a skipped report and exits zero, because a drill that did not run is
// neither a failure nor a pass.

import { runHostedApiIsolationDrill } from './hosted-api-isolation-drill.mjs';

const canonical = process.argv.includes('--canonical');
const databaseUrl = canonical
  ? (process.env.SUPABASE_DATABASE_URL_POOLED || process.env.SUPABASE_DATABASE_URL || null)
  : (process.env.DATABASE_URL || null);
const target = canonical ? 'supabase' : 'rehearsal';

if (typeof databaseUrl !== 'string' || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-api-isolation-v1',
    state: 'skipped',
    reason: canonical ? 'NO_CANONICAL_CONNECTION' : 'NO_HOSTED_CONNECTION',
    hostedVerified: false,
    whatThisDoesNotClose: 'What this does not close: no hosted connection was supplied, so API isolation was not proved. A skipped drill closes no limitation and upholds no capability.'
  }, null, 2) + '\n');
} else {
  const report = await runHostedApiIsolationDrill({ databaseUrl, target });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.status === 'failed') process.exitCode = 1;
}
