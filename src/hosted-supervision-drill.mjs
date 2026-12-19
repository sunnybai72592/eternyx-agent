// The hosted supervision drill: a worker dies, the supervisor notices, and
// what happens next is decided from what is known.
//
// The execution plane keeps the state of a mission, but a mission whose
// worker has stopped answering is a mission in an unknown state, and the
// honest response to an unknown state is not to guess. This drill proves
// that the supervision plane makes that distinction, against a real hosted
// PostgreSQL and with real operating-system processes:
//
//   * it starts a host as its own process, the host claims a work item, does
//     its effect and is then **killed** — the kernel kills it, with no
//     handler, no flush and no goodbye;
//   * the supervisor takes the item over, raises the fence so the dead
//     worker is locked out, and reads the effect back. The effect *is*
//     there, so the work is done, the item succeeds, and **it is never
//     attempted again**: one effect, one attempt;
//   * a second item's host is killed *before* its effect, so the effect is
//     not there. The work is rescheduled after a backoff, the backoff is
//     real — a claim before it is due is refused — and the second attempt
//     does the work. Two attempts, still **one** effect;
//   * a third item's host is **displaced**: its lease runs out while it is
//     still running, another host takes the item with a higher fence, and
//   * the displaced host cannot come back and finish it;
//   * a fourth item's host fails with a code the shared retry policy calls
//     terminal, and the work is not attempted again;
//   * another tenant sees nothing, and another *account* in the same tenant
//     sees nothing;
//   * and the drill cleans up only its own rows, verifies that it did, and
//     computes its verdict *after* the cleanup.
//
// The credential and the session token never reach a command line. They go
// into the child's environment, which is not in the process list, and the
// report carries neither.
//
// What this does not close: this drill proves that a dead worker is noticed,
// that the fence moves, and that an attempt is repeated only when the effect
// can be shown not to have happened. It does not prove that the *effect* is
// the real one: the effect is a file in a scratch directory, and a file is a
// stand-in for a provider, not a provider. It does not prove that a worker
// which is slow rather than dead is handled: a live lease is not taken away
// from a worker that is still working, so a host that hangs holds its item
// until the lease expires. It does not run a fleet, and it does not decide
// what the work was worth. It uses the rehearsal database, not the canonical
// project, unless the operator names the canonical one, and the release gate
// still reports `productionReady: false`.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { root, resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';
import { createHostedSupervisor, SUPERVISION_SCHEMA, SUPERVISION_TABLES } from './muse/hosted-supervisor.mjs';
import { createExternalEffectSink } from './muse/external-effect.mjs';
import { superviseAttempt } from './muse/supervision-runner.mjs';
import { createHostedIdentityStore, IDENTITY_SCHEMA } from './hosted-identity-service.mjs';
import { finalizeDrillReport, runVerifiedCleanup } from './hosted-drill-cleanup.mjs';

const HOST_PATH = join(root, 'src/muse/supervisor-host.mjs');
const SUPERVISION_CANDIDATE = 'db/hosted-supervision-candidate.sql';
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
  actor,
  tenant,
  accountId = null,
  sessionToken = null,
  workItemId = null,
  worker = null,
  effectDirectory = null,
  leaseMs = 5000,
  stopAt = null,
  holdMs = 0,
  failCode = null
}) {
  const args = [
    HOST_PATH,
    '--mode', 'attempt',
    '--actor', actor,
    '--tenant', tenant,
    '--mission', workItemId
  ];
  if (accountId) args.push('--account-id', accountId);
  if (worker) args.push('--worker', worker);
  if (effectDirectory) args.push('--effect-dir', effectDirectory);
  if (stopAt) args.push('--stop-at', stopAt);
  if (failCode) args.push('--fail', failCode);
  args.push('--lease-ms', String(leaseMs));
  if (holdMs) args.push('--hold-ms', String(holdMs));

  const env = { ...process.env };
  env.ETERNYX_SUPERVISION_DATABASE_URL = databaseUrl;
  env.ETERNYX_SUPERVISION_CA = ca || '';
  env.ETERNYX_SUPERVISION_SESSION_TOKEN = sessionToken || '';

  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let report = null;
  let claimed = null;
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
          if (parsed.event === 'claimed') claimed = parsed;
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
  return {
    child,
    done,
    stderr: () => stderr,
    report: () => report,
    claimed: () => claimed,
    // Resolves when the host has told us it holds the item.
    waitForClaim: () => new Promise(resolve => {
      if (claimed) { resolve(claimed); return; }
      const check = setInterval(() => {
        if (claimed) { clearInterval(check); resolve(claimed); }
      }, 25);
      child.on('exit', () => { clearInterval(check); resolve(claimed); });
    })
  };
}

export async function runHostedSupervisionDrill({
  databaseUrl,
  target = 'rehearsal',
  suffix = String(Date.now()),
  applicationName = 'eternyx-agent-supervision-drill'
} = {}) {
  const { database, identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  if (!transport.encrypted) throw Error('TLS_REQUIRED');

  const scope = { actor: 'supervision-drill-' + suffix, tenant: 'supervision-' + suffix };
  const otherTenant = 'supervision-other-' + suffix;
  const email = 'supervision-drill-' + suffix + '@eternyx.invalid';
  const password = 'drill password ' + suffix;
  const effectDirectory = mkdtempSync(join(tmpdir(), 'eternyx-supervision-' + suffix + '-'));
  const performedItem = 'item-performed-' + suffix;
  const absentItem = 'item-absent-' + suffix;
  const displacedItem = 'item-displaced-' + suffix;
  const terminalItem = 'item-terminal-' + suffix;

  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    schema: { supervision: false, identity: false },
    started: null,
    performed: {},
    rescheduled: {},
    displaced: {},
    terminal: {},
    isolation: {},
    cleanup: 'not-attempted',
    cleanupVerified: false,
    cleanupDetail: null,
    workCompleted: false,
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: this drill proves that a dead worker is noticed, that the fence moves, and ' +
      'that an attempt is repeated only when the effect can be shown not to have happened — and nothing more. ' +
      'It does not prove that the effect is the real one: the effect is a file in a scratch directory, and a file ' +
      'is a stand-in for a provider, not a provider. It does not prove that a worker which is slow rather than ' +
      'dead is handled: a live lease is not taken away from a worker that is still working. It does not run a ' +
      'fleet, and it does not decide what the work was worth. It uses the rehearsal database and not the ' +
      'canonical project unless the operator names the canonical one, and the release gate still reports ' +
      '`productionReady: false`.'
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

  // Every host this drill starts is kept, so that a failure can say what the
  // host said before it died. A host that dies leaves no report, and the
  // stderr it wrote is the only trace of it.
  const hosts = [];
  const startHost = options => {
    const handle = runHost(options);
    hosts.push(handle);
    return handle;
  };

  try {
    client = await connectPostgres({ url: databaseUrl, ca: transport.sslrootcert, applicationName });
    const supervisionSchema = await ensureSchema(client, SUPERVISION_SCHEMA, SUPERVISION_CANDIDATE);
    const identitySchema = await ensureSchema(client, IDENTITY_SCHEMA, IDENTITY_CANDIDATE);
    report.schema = {
      supervision: supervisionSchema.applied,
      identity: identitySchema.applied
    };
    if (supervisionSchema.applied) createdSchemas.push(SUPERVISION_SCHEMA);
    if (identitySchema.applied) createdSchemas.push(IDENTITY_SCHEMA);

    identities = createHostedIdentityStore({ client });
    account = await identities.register({ email, password });
    const session = await identities.openSession(account);
    sessionToken = session.token;
    otherAccount = await identities.register({
      email: 'supervision-other-' + suffix + '@eternyx.invalid',
      password
    });

    const supervisor = createHostedSupervisor({ client, accountId: account.id });
    const sink = createExternalEffectSink({ directory: effectDirectory });

    // How many effect files carry a key. The drill counts the directory
    // itself rather than trusting the sink's own tally.
    const effectFiles = async key => {
      const listed = await sink.list();
      return listed.filter(entry => entry.receipt && entry.receipt.key === key).length;
    };

    // The supervisor asks: did the effect happen? For a keyed effect the
    // answer is a fact to be looked up. For an effect that cannot be read
    // back the answer is "nobody knows", and that is what is reported.
    const inspect = async key => {
      const back = await sink.readBack({ key, mode: 'keyed' });
      if (!back.readable) return { present: null };
      return { present: back.found === true };
    };

    // 1 — the worker performs the effect and is then killed.
    {
      const effectKey = 'effect-performed-' + suffix;
      await supervisor.enqueue(scope, {
        workItemId: performedItem,
        kind: 'supervised-effect',
        effectKey,
        effectMode: 'keyed'
      });
      report.started = { enqueued: true, workItemId: performedItem };

      const decision = await superviseAttempt({
        supervisor,
        scope,
        workItemId: performedItem,
        worker: 'worker-performed',
        leaseMs: 10000,
        spawn: () => startHost({
          actor: scope.actor,
          tenant: scope.tenant,
          accountId: account.id,
          sessionToken,
          workItemId: performedItem,
          worker: 'worker-performed',
          effectDirectory,
          leaseMs: 10000,
          stopAt: 'after_effect'
        }),
        inspectEffect: () => inspect(effectKey)
      });

      const item = await supervisor.read(scope, performedItem);
      const files = await effectFiles(effectKey);
      const trace = hosts.map(host => (host.report()?.error ?? '') + ' ' + host.stderr()).join(' | ').trim();
      report.performed = {
        outcome: decision.outcome,
        state: item.state,
        attempts: item.attempts,
        effectFiles: files,
        exitSignal: decision.exit.signal,
        exitCode: decision.exit.code,
        effectPresent: decision.effectPresent
      };
      if (decision.exit.signal !== 'SIGKILL') {
        throw Error('THE_WORKER_WAS_NOT_KILLED_GOT_' + (decision.exit.signal ?? 'code_' + decision.exit.code) + '_' + trace);
      }
      if (decision.outcome !== 'succeeded') {
        throw Error('THE_PERFORMED_WORK_WAS_NOT_SETTLED_GOT_' + decision.outcome);
      }
      if (item.state !== 'succeeded') throw Error('THE_PERFORMED_ITEM_IS_NOT_SUCCEEDED');
      if (item.attempts !== 1) throw Error('THE_PERFORMED_ITEM_WAS_ATTEMPTED_TWICE');
      if (files !== 1) throw Error('THE_PERFORMED_EFFECT_HAPPENED_' + files + '_TIMES');
    }

    // 2 — the worker is killed before its effect, so the work is rescheduled.
    {
      const effectKey = 'effect-absent-' + suffix;
      await supervisor.enqueue(scope, {
        workItemId: absentItem,
        kind: 'supervised-effect',
        effectKey,
        effectMode: 'keyed'
      });

      const decision = await superviseAttempt({
        supervisor,
        scope,
        workItemId: absentItem,
        worker: 'worker-absent',
        leaseMs: 10000,
        spawn: () => startHost({
          actor: scope.actor,
          tenant: scope.tenant,
          accountId: account.id,
          sessionToken,
          workItemId: absentItem,
          worker: 'worker-absent',
          effectDirectory,
          leaseMs: 10000,
          stopAt: 'after_effect_started'
        }),
        inspectEffect: () => inspect(effectKey)
      });

      if (decision.outcome !== 'rescheduled') {
        throw Error('THE_ABSENT_WORK_WAS_NOT_RESCHEDULED_GOT_' + decision.outcome);
      }
      if (decision.effectPresent !== false) {
        throw Error('THE_ABSENT_EFFECT_WAS_NOT_ABSENT_GOT_' + String(decision.effectPresent));
      }
      if (!(decision.delayMs > 0)) throw Error('THE_BACKOFF_WAS_NOT_A_DELAY');

      // The backoff is real: an item that is waiting for its next attempt is
      // refused, and refused for the reason that says why.
      const early = await supervisor.claim(scope, absentItem, { worker: 'worker-early', leaseMs: 1000 });
      if (early.claimed !== false || early.reason !== 'WORK_ITEM_NOT_DUE') {
        throw Error('THE_EARLY_CLAIM_WAS_NOT_REFUSED_GOT_' + (early.reason ?? 'claimed'));
      }

      const waiting = await supervisor.read(scope, absentItem);
      const waitMs = Math.max(0, waiting.nextAttemptAtMs - Date.now()) + 400;
      await sleep(waitMs);

      const second = startHost({
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        workItemId: absentItem,
        worker: 'worker-absent-second',
        effectDirectory,
        leaseMs: 10000
      });
      await second.done;
      const secondReport = second.report();
      if (secondReport?.error) throw Error('THE_SECOND_ATTEMPT_FAILED_' + secondReport.error);

      const item = await supervisor.read(scope, absentItem);
      const files = await effectFiles(effectKey);
      report.rescheduled = {
        outcome: decision.outcome,
        delayMs: decision.delayMs,
        earlyClaimRefused: early.reason,
        state: item.state,
        attempts: item.attempts,
        effectFiles: files
      };
      if (item.state !== 'succeeded') throw Error('THE_RESCHEDULED_ITEM_IS_NOT_SUCCEEDED');
      if (item.attempts !== 2) throw Error('THE_RESCHEDULED_ITEM_WAS_ATTEMPTED_' + item.attempts + '_TIMES');
      if (files !== 1) throw Error('THE_RESCHEDULED_EFFECT_HAPPENED_' + files + '_TIMES');
    }

    // 3 — a worker that is displaced cannot come back and finish the work.
    {
      const effectKey = 'effect-displaced-' + suffix;
      await supervisor.enqueue(scope, {
        workItemId: displacedItem,
        kind: 'supervised-effect',
        effectKey,
        effectMode: 'keyed'
      });

      const first = startHost({
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        workItemId: displacedItem,
        worker: 'worker-displaced',
        effectDirectory,
        leaseMs: 2000,
        holdMs: 6000
      });
      await first.waitForClaim();

      // A live lease is not taken away from a worker that is still working.
      const blocked = startHost({
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        workItemId: displacedItem,
        worker: 'worker-taker',
        effectDirectory,
        leaseMs: 10000
      });
      await blocked.done;
      const blockedReport = blocked.report();
      if (blockedReport?.claimReason !== 'WORK_ITEM_HELD') {
        throw Error('THE_LIVE_LEASE_WAS_NOT_HELD_GOT_' + (blockedReport?.claimReason ?? 'none'));
      }

      // The lease runs out. The second host takes the item with a higher
      // fence. The wait is real: the drill waits for the lease to expire
      // rather than pretending it did.
      await sleep(2500);
      const taker = startHost({
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        workItemId: displacedItem,
        worker: 'worker-taker',
        effectDirectory,
        leaseMs: 10000
      });
      await taker.done;
      const takerReport = taker.report();
      if (takerReport?.error) throw Error('THE_TAKEOVER_FAILED_' + takerReport.error);
      if (!takerReport?.claimed) throw Error('THE_TAKEOVER_DID_NOT_CLAIM');

      await first.done;
      const firstReport = first.report();
      const item = await supervisor.read(scope, displacedItem);
      const files = await effectFiles(effectKey);

      report.displaced = {
        liveLeaseRefused: blockedReport?.claimReason ?? null,
        firstFence: first.claimed()?.fenceToken ?? null,
        takeoverFence: takerReport?.fenceToken ?? null,
        staleFenceRefused: firstReport?.error ?? null,
        state: item.state,
        attempts: item.attempts,
        effectFiles: files
      };
      if (firstReport?.error !== 'SUPERVISION_FENCE_LOST') {
        throw Error('THE_DISPLACED_WORKER_WAS_NOT_REFUSED_GOT_' + (firstReport?.error ?? 'none'));
      }
      if (!(takerReport.fenceToken > first.claimed()?.fenceToken)) {
        throw Error('THE_FENCE_WAS_NOT_MONOTONIC');
      }
      if (item.state !== 'succeeded') throw Error('THE_DISPLACED_ITEM_IS_NOT_SUCCEEDED');
      if (files !== 1) throw Error('THE_DISPLACED_EFFECT_HAPPENED_' + files + '_TIMES');
    }

    // 4 — a failure the shared retry policy calls terminal is not retried.
    {
      await supervisor.enqueue(scope, {
        workItemId: terminalItem,
        kind: 'supervised-effect',
        effectKey: 'effect-terminal-' + suffix,
        effectMode: 'keyed'
      });
      const host = startHost({
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken,
        workItemId: terminalItem,
        worker: 'worker-terminal',
        effectDirectory,
        leaseMs: 10000,
        failCode: 'GOVERNANCE_DENIED'
      });
      await host.done;
      const hostReport = host.report();
      if (hostReport?.error) throw Error('THE_TERMINAL_FAILURE_HOST_FAILED_' + hostReport.error);
      if (hostReport?.state !== 'failed') {
        throw Error('THE_TERMINAL_ITEM_IS_NOT_FAILED_GOT_' + (hostReport?.state ?? 'none'));
      }
      if (hostReport?.retry !== false) throw Error('THE_TERMINAL_FAILURE_WAS_RETRIED');

      const again = await supervisor.claim(scope, terminalItem, { worker: 'worker-again', leaseMs: 1000 });
      const item = await supervisor.read(scope, terminalItem);
      report.terminal = {
        state: item.state,
        retry: hostReport.retry,
        lastError: item.lastError,
        rerunRefused: again.claimed === false ? again.reason : 'CLAIMED'
      };
      if (again.claimed !== false || again.reason !== 'WORK_ITEM_NOT_RUNNABLE') {
        throw Error('THE_TERMINAL_ITEM_WAS_RERUN_GOT_' + (again.reason ?? 'claimed'));
      }
      if (item.attempts !== 1) throw Error('THE_TERMINAL_ITEM_WAS_ATTEMPTED_' + item.attempts + '_TIMES');
    }

    // 5 — another tenant sees nothing.
    {
      const other = await supervisor.read({ actor: scope.actor, tenant: otherTenant }, performedItem);
      report.isolation.tenant = { found: other !== null };
      if (other !== null) throw Error('THE_OTHER_TENANT_SAW_THE_ITEM');
    }

    // 6 — another account in the same tenant sees nothing.
    {
      const other = createHostedSupervisor({ client, accountId: otherAccount.id });
      const found = await other.read(scope, performedItem);
      report.isolation.account = { found: found !== null };
      if (found !== null) throw Error('THE_OTHER_ACCOUNT_SAW_THE_ITEM');
    }

    // 7 — a host that names an account it does not hold the session for is
    // refused, and a revoked session reads nothing.
    {
      const mismatch = startHost({
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: otherAccount.id,
        sessionToken,
        workItemId: performedItem,
        worker: 'worker-mismatch',
        effectDirectory
      });
      await mismatch.done;
      const mismatchReport = mismatch.report();
      report.isolation.accountMismatch = { error: mismatchReport?.error ?? null };
      if (mismatchReport?.error !== 'ACCOUNT_MISMATCH') {
        throw Error('THE_MISMATCHED_ACCOUNT_WAS_NOT_REFUSED_GOT_' + (mismatchReport?.error ?? 'none'));
      }

      const second = await identities.openSession(account);
      await identities.revokeSession(second.token);
      const revoked = startHost({
        actor: scope.actor,
        tenant: scope.tenant,
        accountId: account.id,
        sessionToken: second.token,
        workItemId: performedItem,
        worker: 'worker-revoked',
        effectDirectory
      });
      await revoked.done;
      const revokedReport = revoked.report();
      report.isolation.revoked = { error: revokedReport?.error ?? null };
      if (revokedReport?.error !== 'ACCESS_REVOKED') {
        throw Error('THE_REVOKED_SESSION_WAS_NOT_REFUSED_GOT_' + (revokedReport?.error ?? 'none'));
      }
    }

    report.workCompleted = true;
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    cleanup = await runVerifiedCleanup(client, {
      deletes: [
        {
          label: 'supervision-events',
          sql: 'delete from ' + SUPERVISION_TABLES.events + ' where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'supervision-attempts',
          sql: 'delete from ' + SUPERVISION_TABLES.attempts + ' where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'supervision-work-items',
          sql: 'delete from ' + SUPERVISION_TABLES.workItems + ' where actor=$1 and tenant=$2',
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
          label: 'supervision-work-items',
          sql: 'select count(*)::int as count from ' + SUPERVISION_TABLES.workItems + ' where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'supervision-attempts',
          sql: 'select count(*)::int as count from ' + SUPERVISION_TABLES.attempts + ' where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'supervision-events',
          sql: 'select count(*)::int as count from ' + SUPERVISION_TABLES.events + ' where actor=$1 and tenant=$2',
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
    try { rmSync(effectDirectory, { recursive: true, force: true }); } catch { /* the directory is a scratch space */ }
  }

  // The verdict is calculated after the cleanup has run, so a cleanup that
  // failed can never be reported as a pass.
  finalizeDrillReport(report, cleanup);
  return report;
}
