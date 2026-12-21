#!/usr/bin/env node
import {openHostedObservability} from './hosted-observability.mjs';
import {measureHostedSystem} from './hosted-telemetry.mjs';
import {recordSystemMeasurements} from './system-telemetry.mjs';

const args = process.argv.slice(2);
const flag = name => args.includes(name);

const databaseUrl = process.env.DATABASE_URL || null;
const target = 'rehearsal';
const scope = {actor: process.env.ETERNYX_ACTOR || 'failure-watch-runtime', tenant: process.env.ETERNYX_TENANT || 'local'};

if (typeof databaseUrl !== 'string' || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-failure-watch-runtime-v1',
    status: 'skipped',
    reason: 'NO_HOSTED_CONNECTION',
    hostedVerified: false
  }, null, 2) + '\n');
  process.exit(0);
}

if (!flag('--dry')) {
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-failure-watch-runtime-v1',
    status: 'skipped',
    reason: 'NO_PAGE_ROUTE_CONFIGURED',
    hostedVerified: false,
    note: 'The runtime pages through a pager route that is not configured. The dry run measures and records without declaring incidents or paging.'
  }, null, 2) + '\n');
  process.exit(0);
}

let observability = null;
try {
  observability = await openHostedObservability({databaseUrl, target, scope});
  const measured = await measureHostedSystem({client: observability.client, scope});
  const recorded = await recordSystemMeasurements(observability, measured.measurements);
  const alerts = await observability.alerts();
  const chain = await observability.verify();
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-failure-watch-runtime-v1',
    status: 'passed',
    mode: 'dry',
    endpoint: observability.endpoint,
    recorded: recorded.recorded.length,
    unmeasured: recorded.unmeasured.length,
    alerts: alerts.map(alert => ({sloId: alert.sloId, severity: alert.severity, reason: alert.reason})),
    chain,
    whatThisDoesNotClose: 'What this does not close: a dry run measures and records but declares no incident and pages nobody; the pager route, the hosted incident workflow and the supervised runtime are separate steps.'
  }, null, 2) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-failure-watch-runtime-v1',
    status: 'failed',
    reason: error instanceof Error ? error.message : String(error)
  }, null, 2) + '\n');
  process.exitCode = 1;
} finally {
  if (observability) await observability.close().catch(() => {});
}
