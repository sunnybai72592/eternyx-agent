import { runMandatePartitionDrill } from './mandate-partition-drill.mjs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// The cross-host mandate partition drill, as an operator runs it.
//
// There is nothing to gate here: the drill cuts a link between two local host
// processes and a mandate authority, and it never reaches a network outside
// this machine. So it always runs, and it always says exactly what it
// exercised and what it did not.

const report = await runMandatePartitionDrill();

if (process.env.ETERNYX_MANDATE_PARTITION_EVIDENCE) {
  mkdirSync(process.env.ETERNYX_MANDATE_PARTITION_EVIDENCE, { recursive: true });
  writeFileSync(join(process.env.ETERNYX_MANDATE_PARTITION_EVIDENCE, 'mandate-partition-evidence.json'), JSON.stringify(report, null, 2));
}
process.stdout.write(JSON.stringify({
  schema: report.schema,
  passed: report.passed,
  observed: report.observed,
  checks: report.checks,
  mandateNetworkPartitionExercised: report.mandateNetworkPartitionExercised,
  duplicateActionPreventedAcrossHosts: report.duplicateActionPreventedAcrossHosts,
  twoMachines: report.twoMachines,
  realRemoteHost: report.realRemoteHost,
  hostedDatabase: report.hostedDatabase,
  authenticatedPrincipal: report.authenticatedPrincipal,
  authorityAuthenticated: report.authorityAuthenticated,
  transportEncrypted: report.transportEncrypted,
  clientVerifiesAuthority: report.clientVerifiesAuthority,
  whatThisDoesNotClose: report.whatThisDoesNotClose
}, null, 2) + '\n');
if (!report.passed) process.exitCode = 1;