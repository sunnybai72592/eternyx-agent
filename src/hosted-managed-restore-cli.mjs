#!/usr/bin/env node
// Operator entry point for the managed-restore drill.
//
// It needs a provider token, a project and a connection string, all read from
// the environment so the token never reaches an argument or a log line:
//
//   NEON_API_KEY=... NEON_PROJECT_ID=... DATABASE_URL=... npm run restore:drill
//
// With any of the three missing the drill is skipped and the process exits
// zero, because a drill that could not run is neither a failure nor a pass. It
// exits non-zero only when the drill ran and did not verify the restore.

import {runManagedRestoreDrill} from './hosted-managed-restore-drill.mjs';

const report = await runManagedRestoreDrill();
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
if (report.status === 'failed') process.exitCode = 1;
