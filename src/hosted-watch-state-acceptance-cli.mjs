#!/usr/bin/env node
import {runHostedWatchStateAcceptance} from './hosted-watch-state-acceptance.mjs';

const databaseUrl = process.env.DATABASE_URL || null;

if (typeof databaseUrl !== 'string' || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-hosted-watch-state-acceptance-v1',
    status: 'skipped',
    reason: 'NO_HOSTED_CONNECTION',
    hostedVerified: false
  }, null, 2) + '\n');
} else {
  const report = await runHostedWatchStateAcceptance({databaseUrl, target: 'rehearsal'});
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.status === 'failed') process.exitCode = 1;
}
