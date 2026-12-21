import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runSecretsAndTransportDrill } from './secrets-and-transport-drill.mjs';

// The secrets and transport drill, on the command line.
//
// The drill is offline: it reads the working tree, the build context, the
// published artifact and the log lines of a preview runtime it starts
// itself. It contacts no provider, spends nothing and needs no credential.
//
// Nothing it prints contains a credential. A finding names a rule, a file, a
// line and a column; the value that matched is never part of the report,
// because a report that carries the secret is another place for the secret
// to live.
const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const rootIndex = args.indexOf('--root');

const report = await runSecretsAndTransportDrill({
  root: rootIndex > -1 && args[rootIndex + 1] ? resolve(args[rootIndex + 1]) : undefined
});

if (outIndex > -1 && args[outIndex + 1]) {
  const target = args[outIndex + 1];
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
  console.log('Evidence written to ' + target);
}
console.log(JSON.stringify(report, null, 2));
if (report.status !== 'passed') process.exitCode = 1;
