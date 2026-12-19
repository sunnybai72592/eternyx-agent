// The hosted lifecycle drill: one status for a mission, and every host agrees.
//
// A mission's state is written in three places: the mission plane's thread
// status, the execution plane's state and the ledger's mission state. Any
// host that wants to know "where is this mission?" has to read all of them,
// and two hosts that read them at different moments can answer differently.
// That is not a rounding error: a supervisor that believes a mission is
// running while another host has cancelled it will do work nobody wants done.
//
// This drill proves the unified lifecycle, against a real hosted PostgreSQL:
//
//   * it starts Host A as its own operating-system process, and Host A opens
//     the mission — its thread, its execution and its money;
//   * it starts Host B as a **separate, independent process**, and Host B
//     reads the mission's status: the same status, derived from the same
//     records;
//   * the status is *derived*, never stored: the drill checks that no record
//     holds a copy of it;
//   * only the host holding the lifecycle may move the mission: a second host
//     cannot take a live claim, and a host that was displaced cannot come
//     back with its old fence;
//   * the moves that are allowed are the ones the transition table allows,
//     and each one moves the record that owns the status;
//   * another tenant sees nothing, and another *account* in the same tenant
//     sees nothing;
//   * a host holding the owner's session but naming the other account is
//     refused, and a revoked session reads nothing;
//   * and the drill cleans up only its own rows, verifies that it did, and
//     computes its verdict *after* the cleanup.
//
// The credential and the session token never reach a command line. They go
// into the child's environment, which is not in the process list, and the
// report carries neither.
//
// What this does not close: this drill proves that one rule gives one status,
// that every host agrees on it, and that only one host may move a mission at
// a time. It does not prove that the records move *together*: an advance
// touches the record that owns the status, and the other records are read,
// so a mission can be read in the middle of a move. It does not decide what
// a mission's status should be, and it says nothing about whether the
// mission did any good. It uses the rehearsal database, not the canonical
// project, unless the operator names the canonical one, and the release gate
// still reports `productionReady: false`.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { root, resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';
import { LIFECYCLE_SCHEMA, LIFECYCLE_TABLES } from './muse/hosted-mission-lifecycle.mjs';
import { MISSION_SCHEMA } from './muse/hosted-thread-store.mjs';
import { LEDGER_SCHEMA } from './muse/hosted-cost-ledger.mjs';
import { EXECUTION_SCHEMA } from './muse/hosted-execution-store.mjs';
import { createHostedIdentityStore, IDENTITY_SCHEMA } from './hosted-identity-service.mjs';
import { finalizeDrillReport, runVerifiedCleanup } from './hosted-drill-cleanup.mjs';

const HOST_PATH = join(root, 'src/muse/lifecycle-host.mjs');
const LIFECYCLE_CANDIDATE = 'db/hosted-lifecycle-candidate.sql';
const MISSION_CANDIDATE = 'db/mission-candidate.sql';
const LEDGER_CANDIDATE = 'db/ledger-candidate.sql';
const EXECUTION_CANDIDATE = 'db/execution-candidate.sql';
const IDENTITY_CANDIDATE = 'db/identity-candidate.sql';
const HOST_TIMEOUT_MS = 60000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

async function ensureSchema(client, schema, candidate) {
  const found = await client.query(
    "select nspname from pg_namespace where nspname='" + schema + "'"
  );
  if (found.rows.length) return { applied: false, schema };
  const sql = readFileSync(join(root, candidate), 'utf8');
  await client.execute(sql);
  return { applied: true, schema };
}

// A host, running as its own process.
function spawnHost({
  databaseUrl,
  ca,
  mode,
  actor,
  tenant,
  accountId = null,
  sessionToken = null,
  missionId = null,
  worker = null,
  leaseMs = 5000,
  fenceToken = null,
  to = null,
  amountMicro = 0,
  name
}) {
  const args = [
    HOST_PATH,
    '--mode', mode,
    '--actor', actor,
    '--tenant', tenant,
    '--mission', missionId
  ];
  if (accountId) args.push('--account-id', accountId);
  if (worker) args.push('--worker', worker);
  if (fenceToken !== null) args.push('--fence', String(fenceToken));
  if (to) args.push('--to', to);
  if (amountMicro) args.push('--amount', String(amountMicro));
  args.push('--lease-ms', String(leaseMs));

  const env = { ...process.env };
  env.ETERNYX_LIFECYCLE_DATABASE_URL = databaseUrl;
  env.ETERNYX_LIFECYCLE_CA = ca || '';
  env.ETERNYX_LIFECYCLE_SESSION_TOKEN = sessionToken || '';

  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let report = null;
  let buffer = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === 'report') report = parsed.report;
        } catch {
          // A line that is not JSON is not an event; it is ignored.
        }
      }
      index = buffer.indexOf('\n');
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

  const timeout = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* it is gone already */ } }, HOST_TIMEOUT_MS);
  const done = new Promise(resolve => {
    child.on('exit', (code, signal) => { clearTimeout(timeout); resolve({ code, signal }); });
  });
  return { child, done, stderr: () => stderr, report: () => report };
}

export async function runHostedLifecycleDrill({
  databaseUrl,
  target = 'rehearsal',
  suffix = String(Date.now()),
  applicationName = 'eternyx-agent-lifecycle-drill'
} = {}) {
  const { database, identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  if (!transport.encrypted) throw Error('TLS_REQUIRED');

  const scope = { actor: 'lifecycle-drill-' + suffix, tenant: 'lifecycle-' + suffix };
  const otherTenant = 'lifecycle-other-' + suffix;
  const email = 'lifecycle-drill-' + suffix + '@eternyx.invalid';
  const password = 'drill password ' + suffix;
  const workDirectory = mkdtempSync(join(tmpdir(), 'eternyx-lifecycle-' + suffix + '-'));
  const mission = 'mission-' + suffix;
  const cancelledMission = 'mission-cancelled-' + suffix;

  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    schema: { lifecycle: false, mission: false, ledger: false, identity: false },
    started: null,
    readBack: null,
    agreement: {},
    claim: {},
    moves: [],
    refusals: {},
    isolation: {},
    cleanup: 'not-attempted',
    cleanupVerified: false,
    cleanupDetail: null,
    workCompleted: false,
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: this drill proves that one rule gives one status for a mission, that every ' +
      'host agrees on it, and that only one host may move a mission at a time — and nothing more. It does not ' +
      'prove that a mission\'s records move together: an advance touches the record that owns the status and ' +
      'the other records are read, so a mission can be read in the middle of a move. It does not decide what a ' +
      'mission\'s status should be, and it says nothing about whether the mission did any good. It uses the ' +
      'rehearsal database and not the canonical project unless the operator names the canonical one, and the ' +
      'release gate still reports `productionReady: false`.'
  };

  let client = null;
  let identities = null;
  let account = null;
  let otherAccount = null;
  let sessionToken = null;
  const createdSchemas = [];
  let cleanup = { status: 'failed', verified: false, reasons: ['CLEANUP_NOT_REACHED'], detail: null };

  const runHost = options => spawnHost({
    databaseUrl,
    ca: transport.sslrootcert,
    ...options
  });

  try {
    client = await connectPostgres({ url: databaseUrl, ca: transport.sslrootcert, applicationName });
    const lifecycleSchema = await ensureSchema(client, LIFECYCLE_SCHEMA, LIFECYCLE_CANDIDATE);
    const missionSchema = await ensureSchema(client, MISSION_SCHEMA, MISSION_CANDIDATE);
    const ledgerSchema = await ensureSchema(client, LEDGER_SCHEMA, LEDGER_CANDIDATE);
    const executionSchema = await ensureSchema(client, EXECUTION_SCHEMA, EXECUTION_CANDIDATE);
    const identitySchema = await ensureSchema(client, IDENTITY_SCHEMA, IDENTITY_CANDIDATE);
    report.schema = {
      lifecycle: lifecycleSchema.applied,
      mission: missionSchema.applied,
      ledger: ledgerSchema.applied,
      execution: executionSchema.applied,
      identity: identitySchema.applied
    };
    if (lifecycleSchema.applied) createdSchemas.push(LIFECYCLE_SCHEMA);
    if (missionSchema.applied) createdSchemas.push(MISSION_SCHEMA);
    if (ledgerSchema.applied) createdSchemas.push(LEDGER_SCHEMA);
    if (executionSchema.applied) createdSchemas.push(EXECUTION_SCHEMA);
    if (identitySchema.applied) createdSchemas.push(IDENTITY_SCHEMA);

    identities = createHostedIdentityStore({ client });
    account = await identities.register({ email, password });
    const session = await identities.openSession(account);
    sessionToken = session.token;
    otherAccount = await identities.register({
      email: 'lifecycle-other-' + suffix + '@eternyx.invalid',
      password
    });

    // 1 — Host A opens the mission, as its own process.
    const hostA = runHost({
      mode: 'start',
      actor: scope.actor,
      tenant: scope.tenant,
      accountId: account.id,
      sessionToken,
      missionId: mission,
      name: 'host-a'
    });
    await hostA.done;
    const reportA = hostA.report();
    report.started = { status: reportA?.status ?? null, error: reportA?.error ?? null };
    if (reportA?.error) throw Error('THE_FIRST_HOST_FAILED_' + reportA.error);
    if (reportA?.status !== 'running') throw Error('THE_MISSION_DID_NOT_START_GOT_' + (reportA?.status ?? 'none'));

    // 2 — Host B is a separate process and reads the same status.
    const hostB = runHost({
      mode: 'read',
      actor: scope.actor,
      tenant: scope.tenant,
      accountId: account.id,
      sessionToken,
      missionId: mission,
      name: 'host-b'
    });
    await hostB.done;
    const reportB = hostB.report();
    if (reportB?.error) throw Error('THE_SECOND_HOST_FAILED_' + reportB.error);
    report.readBack = { status: reportB?.status ?? null, sources: reportB?.sources ?? null };
    if (report.readBack.status !== 'running') {
      throw Error('THE_SECOND_HOST_READ_A_DIFFERENT_STATUS_GOT_' + (report.readBack.status ?? 'none'));
    }
    if (report.readBack.sources?.thread !== 'running') throw Error('THE_THREAD_STATUS_WAS_NOT_READ');
    if (report.readBack.sources?.execution !== 'approved') throw Error('THE_EXECUTION_STATE_WAS_NOT_READ');
    if (report.readBack.sources?.ledger !== 'open') throw Error('THE_LEDGER_STATE_WAS_NOT_READ');

    // 3 — the status is derived, never stored: no record holds a copy of it.
    {
      const stored = await client.query(
        'select count(*)::int as count from ' + MISSION_SCHEMA + '.missions' +
        ' where actor=$1 and tenant=$2 and mission_id=$3' +
        " and status not in ('open','running','waiting','done','failed')",
        [scope.actor, scope.tenant, mission]
      );
      const lifecycleRows = await client.query(
        'select count(*)::int as count from ' + LIFECYCLE_SCHEMA + '.claims' +
        ' where actor=$1 and tenant=$2 and mission_id=$3',
        [scope.actor, scope.tenant, mission]
      );
      report.agreement = {
        derivedNotStored: Number(stored.rows[0].count) === 0,
        claimsBeforeAnyClaim: Number(lifecycleRows.rows[0].count) === 0
      };
      if (!report.agreement.derivedNotStored) throw Error('THE_STATUS_WAS_STORED');
      if (!report.agreement.claimsBeforeAnyClaim) throw Error('A_CLAIM_EXISTED_BEFORE_ANY_HOST_CLAIMED');
    }

    // 4 — only one host may hold the lifecycle, and the fence is monotonic.
    {
      const first = runHost({
        mode: 'claim', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: mission, worker: 'worker-a', leaseMs: 2000
      });
      await first.done;
      const firstReport = first.report();
      if (firstReport?.error) throw Error('THE_FIRST_CLAIM_FAILED_' + firstReport.error);
      const fence = firstReport?.fenceToken ?? null;
      if (!fence) throw Error('THE_FIRST_CLAIM_HAD_NO_FENCE');

      // A second host cannot take a live claim.
      const second = runHost({
        mode: 'claim', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: mission, worker: 'worker-b', leaseMs: 30000
      });
      await second.done;
      const secondReport = second.report();
      const refused = secondReport?.error ?? null;

      // After the lease expires, the second host takes it — with a higher fence.
      // The wait is real: the first host's lease is short, and the drill waits
      // for it to expire rather than pretending it did.
      await sleep(2500);
      const third = runHost({
        mode: 'claim', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: mission, worker: 'worker-b', leaseMs: 30000
      });
      await third.done;
      const thirdReport = third.report();
      const nextFence = thirdReport?.fenceToken ?? null;

      report.claim = {
        firstFence: fence,
        liveClaimRefused: refused,
        takeoverFence: nextFence
      };
      if (refused !== 'LIFECYCLE_CLAIMED') {
        throw Error('THE_LIVE_CLAIM_WAS_NOT_REFUSED_GOT_' + (refused ?? 'none'));
      }
      if (!nextFence || nextFence <= fence) throw Error('THE_FENCE_WAS_NOT_MONOTONIC');

      // The displaced host cannot come back with its old fence.
      const stale = runHost({
        mode: 'advance', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: mission,
        worker: 'worker-a', fenceToken: fence, to: 'done'
      });
      await stale.done;
      const staleReport = stale.report();
      report.refusals.staleFence = staleReport?.error ?? null;
      if (staleReport?.error !== 'LIFECYCLE_FENCE_LOST') {
        throw Error('THE_STALE_FENCE_WAS_NOT_REFUSED_GOT_' + (staleReport?.error ?? 'none'));
      }
      report.claim.currentFence = nextFence;
      report.claim.currentWorker = 'worker-b';
    }

    // 5 — the moves that are allowed are the ones the table allows, and each
    // one moves the record that owns the status.
    {
      const fence = report.claim.currentFence;
      const worker = report.claim.currentWorker;

      const toDone = runHost({
        mode: 'advance', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: mission,
        worker, fenceToken: fence, to: 'done'
      });
      await toDone.done;
      const doneReport = toDone.report();
      if (doneReport?.error) throw Error('THE_MOVE_TO_DONE_FAILED_' + doneReport.error);
      if (doneReport?.status !== 'done') throw Error('THE_MISSION_DID_NOT_BECOME_DONE');
      report.moves.push({ to: 'done', status: doneReport.status, owner: doneReport?.advance?.owner ?? null });
      if (doneReport?.advance?.owner !== 'thread') throw Error('THE_DONE_MOVE_DID_NOT_OWN_THE_THREAD');

      // The money is settled by the ledger, and the mission becomes settled.
      const toSettled = runHost({
        mode: 'advance', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: mission,
        worker, fenceToken: fence, to: 'settled', amountMicro: 400000
      });
      await toSettled.done;
      const settledReport = toSettled.report();
      if (settledReport?.error) throw Error('THE_MOVE_TO_SETTLED_FAILED_' + settledReport.error);
      if (settledReport?.status !== 'settled') throw Error('THE_MISSION_DID_NOT_BECOME_SETTLED');
      report.moves.push({ to: 'settled', status: settledReport.status, owner: settledReport?.advance?.owner ?? null });
      if (settledReport?.advance?.owner !== 'ledger') throw Error('THE_SETTLED_MOVE_DID_NOT_OWN_THE_LEDGER');

      // A settled mission cannot be running again.
      const refused = runHost({
        mode: 'advance', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: mission,
        worker, fenceToken: fence, to: 'running'
      });
      await refused.done;
      const refusedReport = refused.report();
      report.refusals.settledToRunning = refusedReport?.error ?? null;
      if (refusedReport?.error !== 'LIFECYCLE_TRANSITION_REFUSED') {
        throw Error('THE_ILLEGAL_MOVE_WAS_NOT_REFUSED_GOT_' + (refusedReport?.error ?? 'none'));
      }
    }

    // 6 — a cancellation is owned by the execution plane.
    {
      const start = runHost({
        mode: 'start', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: cancelledMission
      });
      await start.done;
      const startReport = start.report();
      if (startReport?.error) throw Error('THE_SECOND_MISSION_FAILED_' + startReport.error);

      const claim = runHost({
        mode: 'claim', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: cancelledMission, worker: 'worker-a', leaseMs: 30000
      });
      await claim.done;
      const claimReport = claim.report();
      if (claimReport?.error) throw Error('THE_CANCEL_CLAIM_FAILED_' + claimReport.error);

      const cancel = runHost({
        mode: 'advance', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken, missionId: cancelledMission,
        worker: 'worker-a', fenceToken: claimReport.fenceToken, to: 'cancelled'
      });
      await cancel.done;
      const cancelReport = cancel.report();
      if (cancelReport?.error) throw Error('THE_CANCELLATION_FAILED_' + cancelReport.error);
      if (cancelReport?.status !== 'cancelled') throw Error('THE_MISSION_WAS_NOT_CANCELLED');
      report.moves.push({ to: 'cancelled', status: cancelReport.status, owner: cancelReport?.advance?.owner ?? null });
      if (cancelReport?.advance?.owner !== 'execution') throw Error('THE_CANCEL_DID_NOT_OWN_THE_EXECUTION');
    }

    // 7 — another tenant sees nothing.
    {
      const other = runHost({
        mode: 'read', actor: scope.actor, tenant: otherTenant,
        accountId: account.id, sessionToken, missionId: mission
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.tenant = { status: otherReport?.status ?? null, error: otherReport?.error ?? null };
      if (otherReport?.error) throw Error('THE_OTHER_TENANT_FAILED_' + otherReport.error);
      if (report.isolation.tenant.status !== 'unknown') {
        throw Error('THE_OTHER_TENANT_SAW_A_STATUS_GOT_' + (report.isolation.tenant.status ?? 'none'));
      }
    }

    // 8 — another account in the same tenant sees nothing.
    {
      const other = runHost({
        mode: 'read', actor: scope.actor, tenant: scope.tenant,
        accountId: otherAccount.id, missionId: mission
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.account = { status: otherReport?.status ?? null, error: otherReport?.error ?? null };
      if (otherReport?.error) throw Error('THE_OTHER_ACCOUNT_FAILED_' + otherReport.error);
      if (report.isolation.account.status !== 'unknown') {
        throw Error('THE_OTHER_ACCOUNT_SAW_A_STATUS_GOT_' + (report.isolation.account.status ?? 'none'));
      }
    }

    // 9 — a host that names an account it does not hold the session for is
    // refused.
    {
      const other = runHost({
        mode: 'read', actor: scope.actor, tenant: scope.tenant,
        accountId: otherAccount.id, sessionToken, missionId: mission
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.accountMismatch = { error: otherReport?.error ?? null };
      if (otherReport?.error !== 'ACCOUNT_MISMATCH') {
        throw Error('THE_MISMATCHED_ACCOUNT_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
    }

    // 10 — a revoked session reads nothing.
    {
      const second = await identities.openSession(account);
      await identities.revokeSession(second.token);
      const other = runHost({
        mode: 'read', actor: scope.actor, tenant: scope.tenant,
        accountId: account.id, sessionToken: second.token, missionId: mission
      });
      await other.done;
      const otherReport = other.report();
      report.isolation.revoked = { error: otherReport?.error ?? null };
      if (otherReport?.error !== 'ACCESS_REVOKED') {
        throw Error('THE_REVOKED_SESSION_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
    }

    report.workCompleted = true;
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    cleanup = await runVerifiedCleanup(client, {
      deletes: [
        {
          label: 'lifecycle-transitions',
          sql: 'delete from ' + LIFECYCLE_SCHEMA + '.transitions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'lifecycle-claims',
          sql: 'delete from ' + LIFECYCLE_SCHEMA + '.claims where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'ledger-charges',
          sql: 'delete from ' + LEDGER_SCHEMA + '.charges where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'ledger-missions',
          sql: 'delete from ' + LEDGER_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'mission-charges',
          sql: 'delete from ' + MISSION_SCHEMA + '.charges where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'mission-turns',
          sql: 'delete from ' + MISSION_SCHEMA + '.turns where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'mission-missions',
          sql: 'delete from ' + MISSION_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'execution-actions',
          sql: 'delete from ' + EXECUTION_SCHEMA + '.actions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'execution-claims',
          sql: 'delete from ' + EXECUTION_SCHEMA + '.claims where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'execution-approvals',
          sql: 'delete from ' + EXECUTION_SCHEMA + '.approvals where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'execution-executions',
          sql: 'delete from ' + EXECUTION_SCHEMA + '.executions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'accounts',
          sql: 'delete from ' + IDENTITY_SCHEMA + '.accounts where id=$1 or id=$2',
          parameters: [account?.id ?? '', otherAccount?.id ?? '']
        }
      ],
      verifications: [
        {
          label: 'lifecycle-transitions',
          sql: 'select count(*)::int as count from ' + LIFECYCLE_SCHEMA + '.transitions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'lifecycle-claims',
          sql: 'select count(*)::int as count from ' + LIFECYCLE_SCHEMA + '.claims where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'ledger-missions',
          sql: 'select count(*)::int as count from ' + LEDGER_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'mission-missions',
          sql: 'select count(*)::int as count from ' + MISSION_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'accounts',
          sql: 'select count(*)::int as count from ' + IDENTITY_SCHEMA + '.accounts where id=$1 or id=$2',
          parameters: [account?.id ?? '', otherAccount?.id ?? '']
        }
      ],
      drops: createdSchemas
    });
    report.cleanupDetail = cleanup.detail;
    try { if (client) await client.close(); } catch { /* the drill is over */ }
    try { rmSync(workDirectory, { recursive: true, force: true }); } catch { /* the directory is a scratch space */ }
  }

  // The verdict is calculated after the cleanup has run, so a cleanup that
  // failed can never be reported as a pass.
  finalizeDrillReport(report, cleanup);
  return report;
}
