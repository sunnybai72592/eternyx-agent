// The recovery drill: a real host is killed, and another one finishes the work.
//
// Everything else in the hosted planes is proved with a second connection to
// the same database. This drill is different, because the thing it is
// proving is about a *process*: that a mission survives the death of the
// host that was running it, and that a second, independent process can finish
// it from the database alone.
//
// So the drill does the ugly, real thing:
//
//   * it starts Host A as its own operating-system process;
//   * it lets Host A reach a boundary — waiting for an approval, holding a
//     claimed approval, holding a granted approval, holding a performed
//     action without its receipt, in the middle of a charge, in the middle of
//     an audit, holding an action that cannot be read back;
//   * it kills Host A with SIGKILL, and confirms that the process is really
//     gone — a kill that only closed a socket would prove nothing;
//   * it starts Host B as a fresh, independent process, with nothing in its
//     memory but the command line;
//   * Host B reads the mission out of the database, proves that it owns the
//     plan and the account, grants the approval that was still pending,
//     performs the controlled action, records the charge and the audit entry
//     and finishes the mission;
//   * it replays the approval and the execution request, and the replay must
//     change nothing.
//
// And then it counts. One authorised action. One logical charge. One
// completion receipt. One completion audit event. Not "at most one" — one.
// A recovery that produces zero actions has lost the work; a recovery that
// produces two has done it twice.
//
// The drill also runs the failures around the recovery: two independent
// workers racing for the same mission, a mission in another tenant, a
// mission in another account, a revoked session, a cancelled mission and a
// database connection that dies underneath a working host.
//
// The credential and the session token never reach a command line. They go
// into the child's environment, which is not in the process list, and the
// report carries neither.
//
// What this does not close: this drill proves that a mission survives the
// death of one host and is finished by another, against a real database, with
// real processes. It does not make the agent's deployment restartable —
// nothing here starts a host, notices that one died or reschedules the
// mission; that is the supervisor's job and a later gate. It does not make
// an external effect exactly-once: the effect here is a directory of files,
// and a provider that cannot be read back by an idempotency key stays
// uncertain, which is why the unkeyed boundary ends in reconciliation rather
// than in a second action. It does not encrypt the rows at rest, it does not
// replicate, and it does not set a retention policy for a mission a person
// asked to be forgotten. It uses the rehearsal database, not the canonical
// project, unless the operator names the canonical one, and the release gate
// still reports `productionReady: false`.

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { root, resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';
import { createHostedThreadStore, MISSION_SCHEMA } from './muse/hosted-thread-store.mjs';
import { createHostedExecutionStore, EXECUTION_SCHEMA } from './muse/hosted-execution-store.mjs';
import { createHostedIdentityStore, IDENTITY_SCHEMA } from './hosted-identity-service.mjs';
import { finalizeDrillReport, runVerifiedCleanup } from './hosted-drill-cleanup.mjs';
import { BOUNDARIES } from './muse/recovery-host.mjs';

const HOST_PATH = join(root, 'src/muse/recovery-host.mjs');
const MISSION_CANDIDATE = 'db/mission-candidate.sql';
const EXECUTION_CANDIDATE = 'db/execution-candidate.sql';
const IDENTITY_CANDIDATE = 'db/identity-candidate.sql';

const LEASE_MS = 1000;
const LEASE_WAIT_MS = 1800;
const HOST_TIMEOUT_MS = 60000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

// The schema has to be there before the drill can mean anything. When it is
// not there the drill applies the reviewed candidate, and it says so.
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
  stopAt = null,
  actor,
  tenant,
  mission,
  accountId,
  sessionToken = null,
  effectDirectory,
  effectMode = 'keyed',
  worker,
  leaseMs = LEASE_MS,
  holdMs = 0
}) {
  const args = [
    HOST_PATH,
    '--mode', mode,
    '--actor', actor,
    '--tenant', tenant,
    '--mission', mission,
    '--effect-dir', effectDirectory,
    '--effect-mode', effectMode,
    '--worker', worker,
    '--lease', String(leaseMs)
  ];
  if (stopAt) args.push('--stop-at', stopAt);
  if (accountId) args.push('--account-id', accountId);
  if (holdMs > 0) args.push('--hold', String(holdMs));

  const env = { ...process.env };
  env.ETERNYX_RECOVERY_DATABASE_URL = databaseUrl;
  env.ETERNYX_RECOVERY_CA = ca || '';
  env.ETERNYX_RECOVERY_SESSION_TOKEN = sessionToken || '';

  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const events = [];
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
          events.push(parsed);
          if (parsed.event === 'report') report = parsed.report;
        } catch {
          // A line that is not JSON is not an event; it is ignored.
        }
      }
      index = buffer.indexOf('\n');
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const done = new Promise(resolve => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, events, done, stderr: () => stderr, report: () => report };
}

// Wait for a named event on the host's own output. The host says where it
// is; the drill waits for that rather than guessing with a sleep.
async function waitForEvent(host, name, timeoutMs = HOST_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = host.events.find(event => event.event === name);
    if (found) return found;
    if (Date.now() > deadline) throw Error('THE_HOST_NEVER_REACHED_' + name.toUpperCase());
    await sleep(50);
  }
}

// Kill the host and confirm that it is gone. A kill that only closed a
// socket would leave the process alive with its memory intact, and the
// recovery would be recovering from a process that was never dead.
async function killAndConfirm(host) {
  host.child.kill('SIGKILL');
  const exit = await host.done;
  let alive = true;
  try {
    process.kill(host.child.pid, 0);
  } catch {
    alive = false;
  }
  return { code: exit.code, signal: exit.signal, alive };
}

// The effect files, read from the directory itself. The drill does not trust
// the sink's own tally.
function effectFiles(directory) {
  let names = [];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names.sort();
}

export async function runHostedRecoveryDrill({
  databaseUrl,
  target = 'rehearsal',
  suffix = String(Date.now()),
  applicationName = 'eternyx-agent-recovery-drill'
} = {}) {
  const { database, identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  if (!transport.encrypted) throw Error('TLS_REQUIRED');

  const scope = { actor: 'recovery-drill-' + suffix, tenant: 'recovery-' + suffix };
  const missionPrefix = 'm' + suffix;
  const email = 'recovery-drill-' + suffix + '@eternyx.invalid';
  const password = 'drill password ' + suffix;
  const workDirectory = mkdtempSync(join(tmpdir(), 'eternyx-recovery-' + suffix + '-'));

  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    schema: { mission: false, execution: false, identity: false },
    boundaries: {},
    race: {},
    isolation: {},
    interruption: {},
    replay: {},
    cleanup: 'not-attempted',
    cleanupVerified: false,
    cleanupDetail: null,
    workCompleted: false,
    hostedVerified: false,
    externalActions: true,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: this drill proves that a mission survives the death of one host and is finished ' +
      'by another — against a real database, with real processes — and nothing more. It does not make the ' +
      'agent\'s deployment restartable: nothing here starts a host, notices that one died or reschedules the ' +
      'mission. It does not make an external effect exactly-once: the effect here is a directory of files, and a ' +
      'provider that cannot be read back by an idempotency key stays uncertain, which is why the unkeyed boundary ' +
      'ends in reconciliation rather than in a second action. It does not encrypt the rows at rest, it does not ' +
      'replicate, and it has no retention policy for a mission a person asked to be forgotten. It uses the ' +
      'rehearsal database and not the canonical project unless the operator names the canonical one, and the ' +
      'release gate still reports `productionReady: false`.'
  };

  let client = null;
  let threads = null;
  let executions = null;
  let identities = null;
  let account = null;
  let sessionToken = null;
  const createdSchemas = [];
  let cleanup = { status: 'failed', verified: false, reasons: ['CLEANUP_NOT_REACHED'], detail: null };

  // The facts about one mission, read from the database by the drill itself.
  const inspect = async (missionId, directory) => {
    const execution = await executions.execution(scope, missionId);
    const charges = await threads.charges(scope, missionId);
    const audit = await threads.auditEntries(scope, missionId);
    const receipts = await executions.receipts(scope, missionId);
    return {
      state: execution ? execution.state : null,
      charges: charges.length,
      micro: charges.reduce((total, entry) => total + entry.micro, 0),
      audits: audit.filter(entry => entry.event === 'MISSION_COMPLETED').length,
      receipts: receipts.length,
      effects: effectFiles(directory).length,
      effectNames: effectFiles(directory)
    };
  };

  const runHost = options => spawnHost({
    databaseUrl,
    ca: transport.sslrootcert,
    mode: options.mode,
    stopAt: options.stopAt ?? null,
    actor: options.actor ?? scope.actor,
    tenant: options.tenant ?? scope.tenant,
    mission: options.mission,
    accountId: options.accountId ?? account?.id,
    sessionToken: options.sessionToken === null ? null : (options.sessionToken ?? sessionToken),
    effectDirectory: options.effectDirectory,
    effectMode: options.effectMode ?? 'keyed',
    worker: options.worker,
    leaseMs: options.leaseMs ?? LEASE_MS,
    holdMs: options.holdMs ?? 0
  });

  // One boundary: Host A reaches it and dies, Host B finishes the mission.
  const runBoundary = async (key, stopAt, options = {}) => {
    const missionId = missionPrefix + '-' + key;
    const directory = join(workDirectory, key);
    const hostA = runHost({
      mode: 'start',
      stopAt,
      mission: missionId,
      effectDirectory: directory,
      effectMode: options.effectMode ?? 'keyed',
      worker: 'host-a-' + key
    });
    const entry = { boundary: stopAt, missionId };

    if (stopAt === 'during_charge' || stopAt === 'during_audit') {
      // The host kills itself inside the transaction: it never reports the
      // boundary, because it dies in the middle of it.
      const exit = await hostA.done;
      entry.terminated = { code: exit.code, signal: exit.signal, alive: false };
      if (exit.signal !== 'SIGKILL') throw Error('THE_HOST_DID_NOT_DIE_AT_' + stopAt.toUpperCase());
    } else {
      const eventName = stopAt === 'waiting_for_approval'
        ? 'waiting_for_approval'
        : stopAt === 'after_approval_claim'
          ? 'approval_claimed'
          : stopAt === 'after_approval_persisted'
            ? 'approval_persisted'
            : 'effect_performed';
      await waitForEvent(hostA, eventName);
      entry.terminated = await killAndConfirm(hostA);
      if (entry.terminated.alive) throw Error('THE_HOST_WAS_NOT_DEAD');
      if (entry.terminated.signal !== 'SIGKILL') throw Error('THE_HOST_DID_NOT_DIE_BY_SIGKILL');
    }

    // The dead host's lease has to run out before another worker may take
    // the mission. That wait is the point: a live claim means somebody else
    // is working on it.
    await sleep(LEASE_WAIT_MS);

    const hostB = runHost({
      mode: 'recover',
      mission: missionId,
      effectDirectory: directory,
      effectMode: options.effectMode ?? 'keyed',
      worker: 'host-b-' + key
    });
    const exitB = await hostB.done;
    const reportB = hostB.report();
    entry.hostB = {
      exitCode: exitB.code,
      error: reportB?.error ?? null,
      completed: reportB?.completed === true,
      claimRefused: reportB?.claimRefused === true,
      reconciliationRequired: reportB?.reconciliationRequired === true,
      recovered: reportB?.recovered ?? null
    };
    entry.after = await inspect(missionId, directory);
    entry.replay = reportB?.replay ?? null;
    return entry;
  };

  try {
    client = await connectPostgres({ url: databaseUrl, ca: transport.sslrootcert, applicationName });
    const missionSchema = await ensureSchema(client, MISSION_SCHEMA, MISSION_CANDIDATE);
    const executionSchema = await ensureSchema(client, EXECUTION_SCHEMA, EXECUTION_CANDIDATE);
    const identitySchema = await ensureSchema(client, IDENTITY_SCHEMA, IDENTITY_CANDIDATE);
    report.schema = {
      mission: missionSchema.applied,
      execution: executionSchema.applied,
      identity: identitySchema.applied
    };
    if (missionSchema.applied) createdSchemas.push(MISSION_SCHEMA);
    if (executionSchema.applied) createdSchemas.push(EXECUTION_SCHEMA);
    if (identitySchema.applied) createdSchemas.push(IDENTITY_SCHEMA);

    threads = createHostedThreadStore({ client });
    executions = createHostedExecutionStore({ client });
    identities = createHostedIdentityStore({ client });

    // The account the mission belongs to, and a live session for it.
    account = await identities.register({ email, password });
    const session = await identities.openSession(account);
    sessionToken = session.token;

    // 1..7 — the boundaries. Each one is a mission that Host A started and
    // died in the middle of, and Host B finished.
    for (const boundary of BOUNDARIES) {
      const entry = await runBoundary(boundary.replace(/_/g, '-'), boundary, {
        effectMode: boundary === 'after_effect_unkeyed' ? 'unkeyed' : 'keyed'
      });
      report.boundaries[boundary] = entry;
      const after = entry.after;
      if (boundary === 'after_effect_unkeyed') {
        // The effect cannot be read back. The honest answer is not a second
        // action: it is a mission that waits for a person.
        if (after.state !== 'reconciliation_required') throw Error('THE_MISSION_DID_NOT_ENTER_RECONCILIATION');
        if (after.effects !== 1) throw Error('THE_UNKEYED_EFFECT_HAPPENED_TWICE');
        if (after.charges !== 0) throw Error('THE_MISSION_WAS_CHARGED_WHILE_UNCERTAIN');
        if (after.audits !== 0) throw Error('THE_MISSION_WAS_AUDITED_WHILE_UNCERTAIN');
        if (after.receipts !== 0) throw Error('A_RECEIPT_WAS_STORED_WITHOUT_A_READ_BACK');
        if (!entry.hostB.reconciliationRequired) throw Error('THE_RECOVERY_DID_NOT_ASK_FOR_RECONCILIATION');
        continue;
      }
      if (entry.hostB.error) throw Error('THE_SECOND_HOST_FAILED_' + entry.hostB.error);
      if (!entry.hostB.completed) throw Error('THE_MISSION_WAS_NOT_FINISHED');
      if (after.state !== 'completed') throw Error('THE_MISSION_DID_NOT_REACH_COMPLETED');
      if (after.effects !== 1) throw Error('THE_ACTION_HAPPENED_' + after.effects + '_TIMES');
      if (after.charges !== 1) throw Error('THE_MISSION_WAS_CHARGED_' + after.charges + '_TIMES');
      if (after.audits !== 1) throw Error('THE_MISSION_WAS_AUDITED_' + after.audits + '_TIMES');
      if (after.receipts !== 1) throw Error('THE_RECEIPT_WAS_STORED_' + after.receipts + '_TIMES');
      if (after.micro !== 2500) throw Error('THE_CHARGE_AMOUNT_IS_WRONG');
      const replay = entry.replay ?? {};
      if (replay.chargeChargedAgain) throw Error('THE_REPLAYED_CHARGE_WAS_CHARGED_TWICE');
      if (replay.auditRecordedAgain) throw Error('THE_REPLAYED_AUDIT_WAS_RECORDED_TWICE');
      if (!replay.approvalDuplicate && !replay.approvalRefused) throw Error('THE_REPLAYED_APPROVAL_WAS_NOT_REFUSED');
      if (!replay.staleFenceRefused) throw Error('A_WRITTEN_FENCE_WAS_NOT_REFUSED');
      if (!replay.executionRefused) throw Error('THE_REPLAYED_EXECUTION_WAS_NOT_REFUSED');
    }

    // The recovered mission knows what it recovered: the plan it is finishing
    // is the plan it was given, the account owns it, and the pending approval
    // was still pending.
    const recovered = report.boundaries.waiting_for_approval.hostB.recovered;
    if (!recovered || recovered.planIntegrity !== true) throw Error('THE_PLAN_INTEGRITY_WAS_NOT_PROVED');
    if (!recovered || recovered.accountOwned !== true) throw Error('THE_ACCOUNT_OWNERSHIP_WAS_NOT_PROVED');
    if (!recovered || recovered.pendingApproval !== true) throw Error('THE_PENDING_APPROVAL_WAS_NOT_FOUND');
    report.recovery = recovered;

    // 8 — two independent workers, racing for the same mission.
    {
      const key = 'race';
      const missionId = missionPrefix + '-race';
      const directory = join(workDirectory, key);
      const hostA = runHost({
        mode: 'start',
        stopAt: 'waiting_for_approval',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-a-' + key
      });
      await waitForEvent(hostA, 'waiting_for_approval');
      const terminated = await killAndConfirm(hostA);
      if (terminated.alive) throw Error('THE_HOST_WAS_NOT_DEAD');
      await sleep(LEASE_WAIT_MS);
      const one = runHost({
        mode: 'recover',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-b1-' + key,
        leaseMs: 30000
      });
      const two = runHost({
        mode: 'recover',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-b2-' + key,
        leaseMs: 30000
      });
      const exits = await Promise.all([one.done, two.done]);
      const reports = [one.report(), two.report()];
      const completed = reports.filter(entry => entry && entry.completed === true);
      const refused = reports.filter(entry => entry && entry.claimRefused === true);
      const after = await inspect(missionId, directory);
      report.race = {
        hosts: 2,
        completed: completed.length,
        claimRefused: refused.length,
        refusals: refused.map(entry => entry.claimRefusedReason),
        state: after.state,
        effects: after.effects,
        charges: after.charges,
        audits: after.audits,
        receipts: after.receipts,
        exits: exits.map(exit => ({ code: exit.code, signal: exit.signal }))
      };
      if (completed.length !== 1) throw Error('THE_RACE_DID_NOT_HAVE_EXACTLY_ONE_WINNER');
      if (refused.length !== 1) throw Error('THE_RACE_DID_NOT_REFUSE_EXACTLY_ONE_WORKER');
      if (after.effects !== 1) throw Error('THE_RACE_PERFORMED_THE_ACTION_TWICE');
      if (after.charges !== 1) throw Error('THE_RACE_CHARGED_TWICE');
      if (after.audits !== 1) throw Error('THE_RACE_AUDITED_TWICE');
      if (after.receipts !== 1) throw Error('THE_RACE_STORED_TWO_RECEIPTS');
    }

    // 9 — another tenant cannot see the mission, and cannot act on it.
    {
      const missionId = missionPrefix + '-tenant';
      const directory = join(workDirectory, 'tenant');
      const hostA = runHost({
        mode: 'start',
        stopAt: 'waiting_for_approval',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-a-tenant'
      });
      await waitForEvent(hostA, 'waiting_for_approval');
      await killAndConfirm(hostA);
      await sleep(LEASE_WAIT_MS);
      const other = runHost({
        mode: 'recover',
        mission: missionId,
        tenant: 'other-' + suffix,
        effectDirectory: directory,
        worker: 'host-other-tenant'
      });
      const exit = await other.done;
      const otherReport = other.report();
      const after = await inspect(missionId, directory);
      report.isolation.tenant = {
        error: otherReport?.error ?? null,
        effects: after.effects,
        charges: after.charges,
        exitCode: exit.code
      };
      if (otherReport?.error !== 'EXECUTION_NOT_FOUND') {
        throw Error('THE_OTHER_TENANT_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
      if (after.effects !== 0) throw Error('THE_OTHER_TENANT_PERFORMED_THE_ACTION');
      if (after.charges !== 0) throw Error('THE_OTHER_TENANT_CHARGED_THE_MISSION');
    }

    // 10 — another account cannot finish this mission, even with a live
    // session of the owner.
    {
      const missionId = missionPrefix + '-account';
      const directory = join(workDirectory, 'account');
      const hostA = runHost({
        mode: 'start',
        stopAt: 'waiting_for_approval',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-a-account'
      });
      await waitForEvent(hostA, 'waiting_for_approval');
      await killAndConfirm(hostA);
      await sleep(LEASE_WAIT_MS);
      const other = runHost({
        mode: 'recover',
        mission: missionId,
        accountId: 'other-account-' + suffix,
        effectDirectory: directory,
        worker: 'host-other-account'
      });
      const exit = await other.done;
      const otherReport = other.report();
      const after = await inspect(missionId, directory);
      report.isolation.account = {
        error: otherReport?.error ?? null,
        effects: after.effects,
        charges: after.charges,
        exitCode: exit.code
      };
      if (otherReport?.error !== 'ACCOUNT_MISMATCH') {
        throw Error('THE_OTHER_ACCOUNT_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
      if (after.effects !== 0) throw Error('THE_OTHER_ACCOUNT_PERFORMED_THE_ACTION');
    }

    // 11 — a revoked session cannot recover a mission.
    {
      const missionId = missionPrefix + '-revoked';
      const directory = join(workDirectory, 'revoked');
      const hostA = runHost({
        mode: 'start',
        stopAt: 'waiting_for_approval',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-a-revoked'
      });
      await waitForEvent(hostA, 'waiting_for_approval');
      await killAndConfirm(hostA);
      await sleep(LEASE_WAIT_MS);
      const second = await identities.openSession(account);
      await identities.revokeSession(second.token);
      const other = runHost({
        mode: 'recover',
        mission: missionId,
        sessionToken: second.token,
        effectDirectory: directory,
        worker: 'host-revoked'
      });
      const exit = await other.done;
      const otherReport = other.report();
      const after = await inspect(missionId, directory);
      report.isolation.revoked = {
        error: otherReport?.error ?? null,
        effects: after.effects,
        charges: after.charges,
        exitCode: exit.code
      };
      if (otherReport?.error !== 'ACCESS_REVOKED') {
        throw Error('THE_REVOKED_SESSION_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
      if (after.effects !== 0) throw Error('THE_REVOKED_SESSION_PERFORMED_THE_ACTION');
    }

    // 12 — a cancelled mission is not finished by anybody.
    {
      const missionId = missionPrefix + '-cancelled';
      const directory = join(workDirectory, 'cancelled');
      const hostA = runHost({
        mode: 'start',
        stopAt: 'waiting_for_approval',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-a-cancelled'
      });
      await waitForEvent(hostA, 'waiting_for_approval');
      await killAndConfirm(hostA);
      await sleep(LEASE_WAIT_MS);
      await executions.cancel(scope, missionId);
      const other = runHost({
        mode: 'recover',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-cancelled'
      });
      const exit = await other.done;
      const otherReport = other.report();
      const after = await inspect(missionId, directory);
      report.isolation.cancelled = {
        error: otherReport?.error ?? null,
        state: after.state,
        effects: after.effects,
        exitCode: exit.code
      };
      if (otherReport?.error !== 'MISSION_CANCELLED') {
        throw Error('THE_CANCELLED_MISSION_WAS_NOT_REFUSED_GOT_' + (otherReport?.error ?? 'none'));
      }
      if (after.effects !== 0) throw Error('THE_CANCELLED_MISSION_PERFORMED_THE_ACTION');
      if (after.state !== 'cancelled') throw Error('THE_CANCELLED_MISSION_WAS_NOT_CANCELLED');
    }

    // 13 — the database connection dies underneath a working host. The host
    // does not get to finish, and the mission is not left half done in a way
    // the next host cannot see.
    {
      const key = 'interrupted';
      const missionId = missionPrefix + '-' + key;
      const directory = join(workDirectory, key);
      const hostA = runHost({
        mode: 'start',
        stopAt: 'waiting_for_approval',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-a-' + key
      });
      await waitForEvent(hostA, 'waiting_for_approval');
      await killAndConfirm(hostA);
      await sleep(LEASE_WAIT_MS);
      const working = runHost({
        mode: 'recover',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-b-' + key,
        holdMs: 8000
      });
      await waitForEvent(working, 'holding');
      const killed = await client.query(
        "select pid from pg_stat_activity where application_name like 'eternyx-agent-recovery-host-%' and pid <> pg_backend_pid() order by pid desc limit 5"
      );
      let terminated = 0;
      for (const row of killed.rows) {
        const result = await client.query('select pg_terminate_backend($1) as stopped', [row.pid]);
        if (result.rows[0].stopped) terminated += 1;
      }
      const exit = await working.done;
      const workingReport = working.report();
      const midway = await inspect(missionId, directory);
      await sleep(LEASE_WAIT_MS);
      const finisher = runHost({
        mode: 'recover',
        mission: missionId,
        effectDirectory: directory,
        worker: 'host-c-' + key
      });
      await finisher.done;
      const finisherReport = finisher.report();
      const after = await inspect(missionId, directory);
      report.interruption = {
        backendsTerminated: terminated,
        workingHostError: workingReport?.error ?? null,
        workingHostExitCode: exit.code,
        midway: { state: midway.state, effects: midway.effects, charges: midway.charges, audits: midway.audits },
        finisherCompleted: finisherReport?.completed === true,
        finisherError: finisherReport?.error ?? null,
        after: { state: after.state, effects: after.effects, charges: after.charges, audits: after.audits, receipts: after.receipts }
      };
      if (!workingReport?.error) throw Error('THE_INTERRUPTED_HOST_DID_NOT_FAIL');
      if (midway.effects !== 0) throw Error('THE_INTERRUPTED_HOST_PERFORMED_THE_ACTION');
      if (!finisherReport?.completed) throw Error('THE_MISSION_WAS_NOT_FINISHED_AFTER_THE_INTERRUPTION');
      if (after.effects !== 1) throw Error('THE_ACTION_HAPPENED_' + after.effects + '_TIMES_AFTER_THE_INTERRUPTION');
      if (after.charges !== 1) throw Error('THE_MISSION_WAS_CHARGED_TWICE_AFTER_THE_INTERRUPTION');
      if (after.audits !== 1) throw Error('THE_MISSION_WAS_AUDITED_TWICE_AFTER_THE_INTERRUPTION');
      if (after.receipts !== 1) throw Error('THE_RECEIPT_WAS_STORED_TWICE_AFTER_THE_INTERRUPTION');
    }

    report.workCompleted = true;
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    cleanup = await runVerifiedCleanup(client, {
      deletes: [
        {
          label: 'accounts',
          sql: 'delete from ' + IDENTITY_SCHEMA + '.accounts where id=$1',
          parameters: [account?.id ?? '']
        },
        {
          label: 'executions',
          sql: 'delete from ' + EXECUTION_SCHEMA + '.executions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'missions',
          sql: 'delete from ' + MISSION_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        }
      ],
      verifications: [
        {
          label: 'accounts',
          sql: 'select count(*)::int as count from ' + IDENTITY_SCHEMA + '.accounts where id=$1',
          parameters: [account?.id ?? '']
        },
        {
          label: 'executions',
          sql: 'select count(*)::int as count from ' + EXECUTION_SCHEMA + '.executions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
        },
        {
          label: 'missions',
          sql: 'select count(*)::int as count from ' + MISSION_SCHEMA + '.missions where actor=$1 and tenant=$2',
          parameters: [scope.actor, scope.tenant]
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
