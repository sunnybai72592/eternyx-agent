#!/usr/bin/env node
// Operator entry point for the production-readiness verdict.
//
// It derives the verdict from a release-gate report and prints it. The report
// is read from a path given as the first argument, or from stdin, or — with no
// input — the verdict is derived from no flags, which is the honest answer when
// nothing has run: every condition is a blocker.
//
// It never invents a flag. A condition is met only when the report it read set
// that flag to exactly true.

import {readFileSync} from 'node:fs';
import {deriveReadiness} from './readiness.mjs';

async function readInput() {
  const path = process.argv[2];
  if (path) {
    try {
      return readFileSync(path, 'utf8');
    } catch (error) {
      console.error('Could not read the report at ' + path + ': ' + error.message);
      process.exitCode = 2;
      return null;
    }
  }
  if (process.stdin.isTTY) return null;
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data.trim() ? data : null;
}

const raw = await readInput();
let flags = {};
if (raw) {
  let report;
  try {
    report = JSON.parse(raw);
  } catch {
    console.error('The input is not JSON. Give a release-gate report as a path argument or on stdin.');
    process.exitCode = 2;
  }
  if (report !== undefined && (report === null || typeof report !== 'object' || Array.isArray(report))) {
    console.error('The input is JSON but not a release-gate report object.');
    process.exitCode = 2;
  } else if (report) {
    flags = {
      hostedDatabaseVerified: report.hostedDatabaseVerified,
      tenantIsolationVerified: report.tenantIsolationVerified,
      canonicalDeploymentVerified: report.canonicalDeploymentVerified,
      canonicalAuthenticationVerified: report.canonicalAuthenticationVerified,
      connectionPoolVerified: report.connectionPoolVerified,
      apiRoleIsolationVerified: report.apiRoleIsolationVerified,
      hostDatabasePartitionVerified: report.hostDatabasePartitionVerified,
      pointInTimeRecoveryVerified: report.pointInTimeRecoveryVerified,
      managedPointInTimeRestoreVerified: report.managedPointInTimeRestoreVerified
    };
  }
}

if (process.exitCode !== 2) {
  const verdict = deriveReadiness(flags);
  process.stdout.write(JSON.stringify(verdict, null, 2) + '\n');
  if (!verdict.productionReady) process.exitCode = 1;
}
