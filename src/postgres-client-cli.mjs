#!/usr/bin/env node
// Operator entry point for the PostgreSQL wire client check.
//
// The client is exercised for real by the hosted supervised runtime drill,
// which drives a whole mission through it. This is the narrower check: the
// client's own capabilities against a real server — the version, a bound
// parameter, a server error with its own SQLSTATE, a transaction that is
// rolled back, and a connection that is still usable after both errors.
//
// It proves that the client speaks the protocol. It proves nothing about the
// supervised runtime, which has its own drill.
//
// The connection is taken from the operator environment:
//   SUPABASE_DATABASE_URL or SUPABASE_DATABASE_URL_POOLED for the canonical
//   project, DATABASE_URL for the managed rehearsal database
//
// Nothing is printed except the report, and the report carries no credential.

import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runPostgresClientCheck} from './postgres-client-check.mjs';

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const target = args.find(argument => argument.startsWith('--target='))?.slice('--target='.length) || 'supabase';
  const databaseUrl = target === 'supabase'
    ? (process.env.SUPABASE_DATABASE_URL_POOLED || process.env.SUPABASE_DATABASE_URL)
    : process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('The PostgreSQL client check needs a hosted connection in the operator environment.');
    process.exitCode = 2;
  } else {
    try {
      const report = await runPostgresClientCheck({databaseUrl, target});
      console.log(JSON.stringify(report, null, 2));
      if (report.status !== 'passed') process.exitCode = 1;
    } catch (error) {
      console.error(String(error.message || error));
      process.exitCode = 1;
    }
  }
}
