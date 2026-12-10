#!/usr/bin/env node
// Operator entry point for the real hosted authentication acceptance.
//
// It signs in against the canonical hosted project with the publishable key,
// validates the token with the identity gateway, proves the platform's tenant
// isolation with that signed identity, and removes the identities it created.
//
// The connection is taken from the operator environment:
//   SUPABASE_DATABASE_URL or SUPABASE_DATABASE_URL_POOLED
//   SUPABASE_PUBLISHABLE_KEY
//
// Nothing is printed except the report, and the report carries no credential,
// no token and no password.

import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {authenticateHostedIdentity} from './hosted-authentication.mjs';

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const databaseUrl = process.env.SUPABASE_DATABASE_URL_POOLED || process.env.SUPABASE_DATABASE_URL;
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!databaseUrl || !publishableKey) {
    console.error('The hosted authentication acceptance needs SUPABASE_DATABASE_URL (or SUPABASE_DATABASE_URL_POOLED) and SUPABASE_PUBLISHABLE_KEY in the operator environment.');
    process.exitCode = 2;
  } else {
    try {
      const report = await authenticateHostedIdentity({databaseUrl, publishableKey});
      console.log(JSON.stringify(report, null, 2));
      if (report.status !== 'passed') process.exitCode = 1;
    } catch (error) {
      console.error(String(error.message || error));
      process.exitCode = 1;
    }
  }
}
