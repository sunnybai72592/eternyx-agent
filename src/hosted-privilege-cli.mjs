#!/usr/bin/env node
// Operator entry point for the privilege hardening drill.
//
// It audits the *effective* privileges the API roles hold over every object in
// every Agent schema, shows that the audit sees a privilege given on purpose,
// applies the forward hardening migration and shows that the audit sees it
// gone, and proves tenant, account and credential isolation.
//
// The connection is taken from the operator environment:
//   DATABASE_URL for the managed rehearsal database,
//   SUPABASE_DATABASE_URL or SUPABASE_DATABASE_URL_POOLED for the canonical
//   project.
//
// Nothing is printed except the report, and the report carries no credential.

import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runHostedPrivilegeDrill} from './hosted-privilege-drill.mjs';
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
    console.error('The privilege hardening drill needs a hosted connection in the operator environment.');
    process.exitCode = 2;
  } else {
    try {
      const report = await runHostedPrivilegeDrill({databaseUrl, target});
      console.log(JSON.stringify(report, null, 2));
      if (report.status !== 'passed') process.exitCode = 1;
    } catch (error) {
      console.error(String(error.message || error));
      process.exitCode = 1;
    }
  }
}
