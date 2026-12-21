import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runObservabilityDrill } from './observability-acceptance-drill.mjs';

// The observability drill, on the command line.
//
// The drill is offline. It breaks the model provider, it breaks the
// databases and it delivers the pages through a stubbed webhook, so it
// contacts nothing, spends nothing and needs no credential.
//
// The report carries no value from the system it watched: it names
// objectives, causes and trace ids, and never the payload that failed.
const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');

const report = await runObservabilityDrill();

if (outIndex > -1 && args[outIndex + 1]) {
  const target = args[outIndex + 1];
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
  console.log('Evidence written to ' + target);
}
console.log(JSON.stringify(report, null, 2));
if (report.status !== 'passed') process.exitCode = 1;
