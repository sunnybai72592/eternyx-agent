#!/usr/bin/env node
// Operator entry point for the hosted mission drill.
//
// It opens the hosted mission plane against a real hosted PostgreSQL, runs the
// agent against it, stops the host that ran it, reads the same mission back
// from a second host and proves that a replay does not charge or record the
// work twice.
//
// The connection is taken from the operator environment:
//   DATABASE_URL for the managed rehearsal database,
//   SUPABASE_DATABASE_URL or SUPABASE_DATABASE_URL_POOLED for the canonical
//   project.
//
// Nothing is printed except the report, and the report carries no credential.

import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runHostedMissionDrill} from './hosted-mission-drill.mjs';
import {loadOperatorEnvironment} from './operator-environment.mjs';

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const target = args.find(argument => argument.startsWith('--target='))?.slice('--target='.length) || 'rehearsal';
  // The operator's credentials live in a file that is not committed. A value
  // that is already in the process environment is left alone.
  loadOperatorEnvironment();
  const databaseUrl = target === 'supabase'
    ? (process.env.SUPABASE_DATABASE_URL_POOLED || process.env.SUPABASE_DATABASE_URL)
    : process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('The hosted mission drill needs a hosted connection in the operator environment.');
    process.exitCode = 2;
  } else {
    try {
      const report = await runHostedMissionDrill({databaseUrl, target});
      console.log(JSON.stringify(report, null, 2));
      if (report.status !== 'passed') process.exitCode = 1;
    } catch (error) {
      console.error(String(error.message || error));
      process.exitCode = 1;
    }
  }
}
