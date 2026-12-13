#!/usr/bin/env node
// Operator entry point for the tenant isolation drill.
//
// It runs the drill against the connection in the operator environment and
// prints one report. The connection is taken from DATABASE_URL for the managed
// rehearsal database. With no connection the drill is not attempted: the
// process prints a skipped report and exits zero, because a drill that did not
// run is neither a failure nor a pass.

import { runHostedTenantIsolationDrill } from './hosted-tenant-isolation-drill.mjs';

const databaseUrl = process.env.DATABASE_URL || null;

if (typeof databaseUrl !== 'string' || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-tenant-isolation-v1',
    state: 'skipped',
    reason: 'NO_HOSTED_CONNECTION',
    hostedVerified: false,
    whatThisDoesNotClose: 'What this does not close: no hosted connection was supplied, so no tenant isolation was proved. A skipped drill closes no limitation and upholds no capability.'
  }, null, 2) + '\n');
} else {
  const report = await runHostedTenantIsolationDrill({ databaseUrl, target: 'rehearsal' });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.status === 'failed') process.exitCode = 1;
}
