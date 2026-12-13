#!/usr/bin/env node
// Operator entry point for the hosted suite.
//
// It runs the four hosted drills against the connection in the operator
// environment and prints one report. With no connection it prints a skipped
// report and exits zero, because a suite that did not run is not a failure and
// it is not a pass either.
//
// The connection is taken from DATABASE_URL for the managed rehearsal
// database. The canonical project is not addressed here: that is the
// Supabase target, and it is named by the project reference and not by a
// connection string in this environment.

import { runHostedSuite } from './hosted-suite-drill.mjs';

const databaseUrl = process.env.DATABASE_URL || null;
const report = await runHostedSuite({ databaseUrl, target: 'rehearsal' });
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
if (report.state === 'failed') process.exitCode = 1;
