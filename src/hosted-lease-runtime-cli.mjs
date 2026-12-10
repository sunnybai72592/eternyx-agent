#!/usr/bin/env node
// Operator entry point for the hosted cross-host lease drill.
//
// It opens the lease runtime against a real hosted PostgreSQL, lets two
// hosts contend for the same tenant-scoped lease, and proves that the
// database refuses the contended acquisition, refuses the renewal of an
// expired lease, fences out the host that was replaced, and recomputes the
// whole event chain.
//
// The connection is taken from the operator environment:
//   SUPABASE_DATABASE_URL or SUPABASE_DATABASE_URL_POOLED for the canonical
//   project, DATABASE_URL for the managed rehearsal database
//
// Nothing is printed except the report, and the report carries no credential.

import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runHostedLeaseDrill} from './hosted-lease-runtime-drill.mjs';

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const target = args.find(argument => argument.startsWith('--target='))?.slice('--target='.length) || 'supabase';
  const databaseUrl = target === 'supabase'
    ? (process.env.SUPABASE_DATABASE_URL_POOLED || process.env.SUPABASE_DATABASE_URL)
    : process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('The hosted lease drill needs a hosted connection in the operator environment.');
    process.exitCode = 2;
  } else {
    try {
      const report = await runHostedLeaseDrill({databaseUrl, target});
      console.log(JSON.stringify(report, null, 2));
      if (report.status !== 'passed') process.exitCode = 1;
    } catch (error) {
      console.error(String(error.message || error));
      process.exitCode = 1;
    }
  }
}
