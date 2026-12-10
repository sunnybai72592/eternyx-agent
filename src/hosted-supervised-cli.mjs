#!/usr/bin/env node
// Operator entry point for the hosted supervised runtime drill.
//
// It opens the Agent's supervised runtime against a real hosted PostgreSQL,
// drives one mission through it, and proves that the refusals are the
// database's own refusals: a second owner cannot approve, claim, checkpoint
// or settle another owner's mission, and a receipt that does not match the
// reviewed graph is refused.
//
// The connection is taken from the operator environment:
//   SUPABASE_DATABASE_URL or SUPABASE_DATABASE_URL_POOLED for the canonical
//   project, DATABASE_URL for the managed rehearsal database
//
// Nothing is printed except the report, and the report carries no credential.

import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runHostedSupervisedDrill} from './hosted-supervised-drill.mjs';

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const target = args.find(argument => argument.startsWith('--target='))?.slice('--target='.length) || 'supabase';
  const databaseUrl = target === 'supabase'
    ? (process.env.SUPABASE_DATABASE_URL_POOLED || process.env.SUPABASE_DATABASE_URL)
    : process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('The hosted supervised drill needs a hosted connection in the operator environment.');
    process.exitCode = 2;
  } else {
    try {
      const report = await runHostedSupervisedDrill({databaseUrl, target});
      console.log(JSON.stringify(report, null, 2));
      if (report.status !== 'passed') process.exitCode = 1;
    } catch (error) {
      console.error(String(error.message || error));
      process.exitCode = 1;
    }
  }
}
