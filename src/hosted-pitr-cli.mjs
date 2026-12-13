#!/usr/bin/env node
// Operator entry point for the point-in-time recovery drill.
//
// The drill needs no hosted connection and no provider credential: it starts a
// PostgreSQL cluster on this machine, archives WAL, and restores a base backup
// to two chosen moments. With `--keep` it leaves the work directory behind for
// inspection. It exits zero when the drill passes or when the machine has no
// PostgreSQL server binaries to run it, because a drill that could not run is
// neither a failure nor a pass; it exits non-zero only when the drill ran and
// failed.

import { runPointInTimeRecoveryDrill } from './hosted-pitr-drill.mjs';

const keep = process.argv.includes('--keep');
const report = await runPointInTimeRecoveryDrill({ keep });
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
if (report.status === 'failed') process.exitCode = 1;
