#!/usr/bin/env node
import {runHostedFailureTraceAcceptance} from './hosted-failure-trace-acceptance.mjs';

const databaseUrl = process.env.DATABASE_URL || null;

if (typeof databaseUrl !== 'string' || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-hosted-failure-trace-acceptance-v1',
    status: 'skipped',
    reason: 'NO_HOSTED_CONNECTION',
    hostedVerified: false
  }, null, 2) + '\n');
} else {
  const report = await runHostedFailureTraceAcceptance({databaseUrl, target: 'rehearsal'});
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.status === 'failed') process.exitCode = 1;
}
