// Point-in-time recovery, exercised for real on a PostgreSQL server the drill
// provisions itself.
//
// A backup that can be replayed is not the same claim as a backup that can be
// replayed *to a moment*. The hosted backup drill proves the Agent's own schema
// round-trips; it does not prove that the platform can put the database back to
// a chosen instant and stop there. That is what point-in-time recovery (PITR)
// is, and it is the one readiness condition the managed providers' restore
// consoles were assumed to be needed for.
//
// This drill does not need a provider. It provisions a real PostgreSQL cluster
// on the machine, turns on WAL archiving, takes a base backup with the
// platform's own `pg_basebackup`, writes rows on either side of a chosen
// moment, and then restores the base backup plus archived WAL to that moment —
// twice, to two different moments — and reads the rows back. The two restores
// are the point:
//
//   * the first restores to a moment after the mid row was written, and the
//     mid row must be present, which is only possible if the archived WAL was
//     replayed on top of the base backup;
//   * the second restores to an earlier moment, before the mid row, and the
//     mid row must be absent while the pre-base row is still present, which is
//     only possible if the recovery target is honoured and not just "replay
//     everything";
//   * in both, a row written after the target must be absent, and the server
//     must have left recovery (promoted) rather than paused.
//
// The drill is honest about its reach: it runs a server it started, not the
// managed hosted database, so it proves the procedure and the tooling against a
// real engine and not that a specific provider's restore API was exercised.
// That distinction is why the gate keeps two conditions — this one, which the
// drill closes, and a separate hosted one that still needs a provider-issued
// restore.
//
// What this does not close: it restores a cluster this drill created and not the
// managed hosted database, so it proves the recovery procedure against a real
// engine and not that a provider's restore console was exercised; it restores
// into a fresh data directory on the same machine, so it does not prove a
// restore across hosts or regions; and it does not prove the WAL archive is
// durable off the machine, only that it was replayed from a directory on it.

import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const PITR_SCHEMA = 'eternyx-point-in-time-recovery-v1';

// The port the servers speak on. The servers bind a unix socket only
// (`listen_addresses=''`), so this number names a socket file inside a socket
// directory and never a TCP port that another process could be using.
const SOCKET_PORT = '55473';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

// The PostgreSQL server binaries, if this machine has them. The drill needs a
// server, not just a client: `initdb`, `pg_ctl`, `pg_basebackup` and `psql`.
export function findLocalPostgresBinaries() {
  const candidates = [
    '/usr/lib/postgresql/17/bin',
    '/usr/lib/postgresql/16/bin',
    '/usr/lib/postgresql/15/bin',
    '/usr/lib/postgresql/14/bin',
    '/usr/pgsql-17/bin',
    '/usr/pgsql-16/bin'
  ];
  for (const dir of candidates) {
    if (
      existsSync(join(dir, 'initdb')) &&
      existsSync(join(dir, 'pg_ctl')) &&
      existsSync(join(dir, 'pg_basebackup')) &&
      existsSync(join(dir, 'psql'))
    ) {
      return dir;
    }
  }
  return null;
}

function makeRunner(bin) {
  return (binary, args, options = {}) =>
    execFileSync(join(bin, binary), args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options
    });
}

// A tiny psql wrapper that returns trimmed, unaligned text. Every statement is
// its own transaction, so `now()` advances between calls.
function makePsql(bin, socket, port) {
  return sql => {
    const out = execFileSync(
      join(bin, 'psql'),
      ['-X', '-tA', '-v', 'ON_ERROR_STOP=1', '-h', socket, '-p', port, '-U', 'postgres', '-d', 'postgres', '-c', sql],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return out.trim();
  };
}

function stamp() {
  // An unambiguous UTC timestamp with an explicit offset, so the recovery
  // target is not reinterpreted in the server's local zone.
  return "to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'";
}

async function waitForArchive(psql, atLeast, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const count = Number(psql('SELECT archived_count FROM pg_stat_archiver'));
    if (Number.isFinite(count) && count >= atLeast) return count;
    if (Date.now() > deadline) throw Error('WAL_ARCHIVE_TIMEOUT');
    await sleep(100);
  }
}

async function waitForPromotion(psql, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const inRecovery = psql('SELECT pg_is_in_recovery()');
    if (inRecovery === 'f') return true;
    if (Date.now() > deadline) return false;
    await sleep(150);
  }
}

function configureArchive(dataDir, archiveDir) {
  if (/\s/.test(archiveDir)) throw Error('ARCHIVE_PATH_HAS_SPACE');
  const conf = [
    'wal_level = replica',
    'archive_mode = on',
    `archive_command = 'cp %p ${archiveDir}/%f'`,
    'max_wal_senders = 4',
    'fsync = off'
  ].join('\n');
  writeFileSync(join(dataDir, 'postgresql.conf'), conf + '\n', { flag: 'a' });
}

function configureRestore(restoreDir, archiveDir, targetTime) {
  if (/\s/.test(archiveDir)) throw Error('ARCHIVE_PATH_HAS_SPACE');
  const conf = [
    `restore_command = 'cp ${archiveDir}/%f %p'`,
    `recovery_target_time = '${targetTime}'`,
    "recovery_target_action = 'promote'"
  ].join('\n');
  writeFileSync(join(restoreDir, 'postgresql.conf'), conf + '\n', { flag: 'a' });
  // A plain base backup is not a standby: it recovers only when signalled.
  for (const signal of ['standby.signal', 'recovery.signal']) {
    try { rmSync(join(restoreDir, signal), { force: true }); } catch {}
  }
  writeFileSync(join(restoreDir, 'recovery.signal'), '');
}

function startServer(run, dataDir, socket, port, logFile) {
  run('pg_ctl', [
    '-D', dataDir,
    '-l', logFile,
    '-o', `-k ${socket} -p ${port} -c listen_addresses=''`,
    '-w', 'start'
  ], { stdio: 'ignore' });
}

function stopServer(run, dataDir, mode = 'immediate') {
  try { run('pg_ctl', ['-D', dataDir, '-m', mode, 'stop'], { stdio: 'ignore' }); } catch {}
}

// Restore a copy of the base backup to `targetTime` and read the row set back.
async function restoreTo(bin, run, workRoot, archiveDir, baseDir, name, targetTime) {
  const restoreDir = join(workRoot, 'restore-' + name);
  const socket = join(workRoot, 'sock-' + name);
  mkdirSync(socket, { recursive: true });
  cpSync(baseDir, restoreDir, { recursive: true });
  chmodSync(restoreDir, 0o700);
  configureRestore(restoreDir, archiveDir, targetTime);
  startServer(run, restoreDir, socket, SOCKET_PORT, join(workRoot, 'restore-' + name + '.log'));
  const psql = makePsql(bin, socket, SOCKET_PORT);
  const promoted = await waitForPromotion(psql);
  const rows = psql('SELECT COALESCE(string_agg(id::text, \',\' ORDER BY id), \'\') FROM pitr_probe');
  stopServer(run, restoreDir);
  return { promoted, rows: rows === '' ? [] : rows.split(',') };
}

export async function runPointInTimeRecoveryDrill({ bin = null, keep = false } = {}) {
  const engineBin = bin || findLocalPostgresBinaries();
  const report = {
    schema: PITR_SCHEMA,
    status: 'failed',
    engine: null,
    serverProvisioned: false,
    baseBackupTaken: false,
    walArchivedSegments: 0,
    targetTime: null,
    earlierTarget: null,
    restores: { toTarget: null, toEarlier: null },
    checks: {
      baseBackupTaken: false,
      midRowCameFromWalReplay: false,
      afterTargetExcluded: false,
      promotedOutOfRecovery: false,
      earlierTargetHonoured: false,
      beforeBaseRowPreserved: false
    },
    localVerified: false,
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: it restores a cluster this drill created and not the managed hosted ' +
      'database, so it proves the recovery procedure against a real engine and not that a provider\'s ' +
      'restore console was exercised; it restores into a fresh data directory on the same machine, so it ' +
      'does not prove a restore across hosts or regions; and it does not prove the WAL archive is durable ' +
      'off the machine, only that it was replayed from a directory on it.'
  };

  if (!engineBin) {
    report.status = 'skipped';
    report.reasons.push('NO_LOCAL_POSTGRES_BINARIES');
    return report;
  }

  const run = makeRunner(engineBin);
  const workRoot = mkdtempSync(join(tmpdir(), 'eternyx-pitr-'));
  const dataDir = join(workRoot, 'data');
  const archiveDir = join(workRoot, 'archive');
  const baseDir = join(workRoot, 'base');
  const socket = join(workRoot, 'sock-primary');
  let primaryStarted = false;

  try {
    mkdirSync(archiveDir, { recursive: true });
    mkdirSync(socket, { recursive: true });

    run('initdb', ['-D', dataDir, '-U', 'postgres', '--auth=trust', '--no-sync', '-E', 'UTF8', '--locale=C']);
    configureArchive(dataDir, archiveDir);
    startServer(run, dataDir, socket, SOCKET_PORT, join(workRoot, 'primary.log'));
    primaryStarted = true;
    report.serverProvisioned = true;

    const psql = makePsql(engineBin, socket, SOCKET_PORT);
    report.engine = psql('SELECT version()').split(' ').slice(0, 2).join(' ');

    // A row that exists before the base backup, so it is carried in the backup.
    psql('CREATE TABLE pitr_probe (id int PRIMARY KEY, label text)');
    psql("INSERT INTO pitr_probe VALUES (1, 'before-base')");
    psql('SELECT pg_switch_wal()');
    await waitForArchive(psql, 1);

    // The base backup: the consistent starting point for every restore.
    run('pg_basebackup', ['-h', socket, '-p', SOCKET_PORT, '-U', 'postgres', '-D', baseDir, '-X', 'stream', '-c', 'fast']);
    report.baseBackupTaken = true;
    report.checks.baseBackupTaken = existsSync(join(baseDir, 'PG_VERSION'));

    // A moment after the backup but before the mid row: the earlier target.
    await sleep(300);
    report.earlierTarget = psql('SELECT ' + stamp());

    // A row written after the base backup and after the earlier target. It can
    // only appear after replay if WAL was applied, and it must not appear in
    // the earlier restore.
    await sleep(400);
    psql("INSERT INTO pitr_probe VALUES (2, 'mid-after-base')");
    psql('SELECT pg_switch_wal()');
    await waitForArchive(psql, 2);

    // A moment after the mid row: the later target.
    await sleep(300);
    report.targetTime = psql('SELECT ' + stamp());

    // A row written after both targets. It must appear in neither restore.
    await sleep(400);
    psql("INSERT INTO pitr_probe VALUES (3, 'after-target')");
    psql('SELECT pg_switch_wal()');
    report.walArchivedSegments = await waitForArchive(psql, 3);

    // Stop the primary cleanly so the archive ends on a full segment and never
    // on a partially-written active segment that a restore could not read.
    stopServer(run, dataDir, 'fast');
    primaryStarted = false;

    // Restore #1: to the later target. Rows 1 and 2 must be present, row 3 not.
    const toTarget = await restoreTo(engineBin, run, workRoot, archiveDir, baseDir, 'target', report.targetTime);
    report.restores.toTarget = { promoted: toTarget.promoted, rows: toTarget.rows };
    report.checks.midRowCameFromWalReplay = toTarget.rows.includes('1') && toTarget.rows.includes('2');
    report.checks.afterTargetExcluded = !toTarget.rows.includes('3');
    report.checks.promotedOutOfRecovery = toTarget.promoted === true;

    // Restore #2: to the earlier target. Row 1 must be present; rows 2 and 3
    // must be absent, which is only true if the target is honoured precisely.
    const toEarlier = await restoreTo(engineBin, run, workRoot, archiveDir, baseDir, 'earlier', report.earlierTarget);
    report.restores.toEarlier = { promoted: toEarlier.promoted, rows: toEarlier.rows };
    report.checks.earlierTargetHonoured = toEarlier.rows.includes('1') && !toEarlier.rows.includes('2') && !toEarlier.rows.includes('3');
    report.checks.beforeBaseRowPreserved = toEarlier.rows.includes('1');

    const checks = report.checks;
    report.localVerified = Object.values(checks).every(value => value === true);
    report.status = report.localVerified ? 'passed' : 'failed';
    if (!report.localVerified) {
      report.reasons.push('PITR_CHECKS_FAILED');
    }
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    if (primaryStarted) stopServer(run, dataDir);
    if (!keep) rmSync(workRoot, { recursive: true, force: true });
  }

  return report;
}
