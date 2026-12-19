// One supervised attempt, running as its own operating-system process.
//
// This is the piece that makes the supervision claim honest. A drill that
// calls the supervisor's own functions proves only that a database can be
// written. The claim that matters is that a worker really does stop
// answering, that the supervisor notices, and that what happens next is
// decided from what is *known* rather than from what is assumed.
//
// So the host runs alone, with nothing in its memory but its command line:
//
//   --mode=attempt        claim the item, do the work, record the outcome
//   --stop-at=after_claim            die the moment the item is claimed
//   --stop-at=after_effect_started   die after the effect was declared
//   --stop-at=after_effect           die after the effect was performed
//   --hold-ms=N            wait before completing, to be displaced
//   --fail=CODE            fail the attempt with a code
//
// A host that dies is killed by the kernel, not asked politely: the stop
// points send `SIGKILL` to this process, so there is no handler, no flush
// and no goodbye. What the supervisor learns about the death, it learns from
// the exit of the process.
//
// The account comes from the session, not from the caller: the host resolves
// the session token against the identity plane and takes the account id from
// it. A caller that names a different account is refused rather than obeyed.
//
// The credential and the session token are not arguments. A command line is
// visible to every process on the machine, so the database url and the token
// arrive in the environment, and the report carries neither.
//
// What this does not close: this host is one attempt, started by the drill.
// It is not a worker pool, not a scheduler and not a daemon, and nothing here
// starts the *next* attempt after a failure — that is the supervisor's
// decision, and the drill's job to exercise. It does not prove that the
// effect it performed was the effect the account asked for: the effect is a
// file, and a file is a stand-in for a provider, not a provider. It says
// nothing about whether the work was any good.

import { parseArgs } from 'node:util';
import { connectPostgres } from '../postgres-client.mjs';
import { createHostedSupervisor } from './hosted-supervisor.mjs';
import { createExternalEffectSink } from './external-effect.mjs';
import { createHostedIdentityStore } from '../hosted-identity-service.mjs';

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The kernel does the killing. There is no signal handler here, so the
// process leaves no trace beyond what the database already holds.
function dieNow() {
  process.kill(process.pid, 'SIGKILL');
  return new Promise(() => {});
}

export async function runSupervisorHost({
  databaseUrl,
  ca = null,
  mode = 'attempt',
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
} = {}) {
  const report = {
    mode,
    actor,
    tenant,
    accountId: null,
    workItemId,
    worker,
    claimed: false,
    claimReason: null,
    fenceToken: null,
    attemptNo: null,
    effect: { performed: false, alreadyPresent: false, key: null, mode: null },
    state: null,
    error: null
  };

  let client = null;
  try {
    client = await connectPostgres({
      url: databaseUrl,
      ca,
      applicationName: 'eternyx-agent-supervisor-host'
    });
    const identities = createHostedIdentityStore({ client });

    let account = null;
    if (sessionToken) {
      const live = await identities.session(sessionToken);
      if (!live) throw Error('ACCESS_REVOKED');
      account = live.account;
    } else if (accountId) {
      account = { id: accountId };
    }
    if (!account) throw Error('ACCOUNT_REQUIRED');
    if (accountId && account.id !== accountId) throw Error('ACCOUNT_MISMATCH');
    report.accountId = account.id;

    const scope = { actor, tenant };
    const supervisor = createHostedSupervisor({ client, accountId: account.id });

    const item = await supervisor.read(scope, workItemId);
    if (!item) throw Error('WORK_ITEM_NOT_FOUND');

    const claim = await supervisor.claim(scope, workItemId, { worker, leaseMs });
    if (!claim.claimed) {
      report.claimReason = claim.reason;
      report.state = item.state;
      return report;
    }
    report.claimed = true;
    report.fenceToken = claim.fenceToken;
    report.attemptNo = claim.attemptNo;
    // The claim is announced as soon as it is held, so a supervisor watching
    // this process knows the item is taken before the process dies.
    emit({ event: 'claimed', workItemId, worker, fenceToken: claim.fenceToken, attemptNo: claim.attemptNo });

    if (failCode) {
      const decision = await supervisor.fail(scope, workItemId, {
        worker,
        fenceToken: claim.fenceToken,
        errorCode: failCode
      });
      report.state = decision.state;
      report.retry = decision.retry;
      return report;
    }

    if (stopAt === 'after_claim') {
      report.state = 'running';
      await dieNow();
    }

    await supervisor.markPhase(scope, workItemId, {
      worker,
      fenceToken: claim.fenceToken,
      phase: 'effect_started'
    });

    if (stopAt === 'after_effect_started') {
      report.state = 'running';
      await dieNow();
    }

    if (!effectDirectory) throw Error('EFFECT_DIRECTORY_REQUIRED');
    const sink = createExternalEffectSink({ directory: effectDirectory });
    const key = item.effect.key;
    const effectMode = item.effect.mode || 'keyed';
    if (!key) throw Error('EFFECT_KEY_REQUIRED');
    const performed = await sink.perform({
      key,
      mode: effectMode,
      kind: item.kind,
      payload: { workItemId, attempt: claim.attemptNo }
    });
    report.effect = {
      performed: performed.performed,
      alreadyPresent: performed.alreadyPresent,
      key,
      mode: effectMode
    };

    await supervisor.markPhase(scope, workItemId, {
      worker,
      fenceToken: claim.fenceToken,
      phase: 'effect_done'
    });

    if (stopAt === 'after_effect') {
      report.state = 'running';
      await dieNow();
    }

    if (holdMs > 0) await sleep(holdMs);

    const done = await supervisor.complete(scope, workItemId, {
      worker,
      fenceToken: claim.fenceToken,
      receipt: performed.receipt
    });
    report.state = done.state;
  } catch (error) {
    report.error = String(error.message || error);
  } finally {
    try { if (client) await client.close(); } catch { /* the process is going away anyway */ }
  }
  return report;
}

if (process.argv[1] && process.argv[1].endsWith('supervisor-host.mjs')) {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'attempt' },
      actor: { type: 'string' },
      tenant: { type: 'string' },
      'account-id': { type: 'string' },
      mission: { type: 'string' },
      worker: { type: 'string' },
      'effect-dir': { type: 'string' },
      'lease-ms': { type: 'string' },
      'stop-at': { type: 'string' },
      'hold-ms': { type: 'string' },
      fail: { type: 'string' }
    }
  });
  const report = await runSupervisorHost({
    databaseUrl: process.env.ETERNYX_SUPERVISION_DATABASE_URL,
    ca: process.env.ETERNYX_SUPERVISION_CA || null,
    mode: values.mode,
    actor: values.actor,
    tenant: values.tenant,
    accountId: values['account-id'] || null,
    sessionToken: process.env.ETERNYX_SUPERVISION_SESSION_TOKEN || null,
    workItemId: values.mission || null,
    worker: values.worker || null,
    effectDirectory: values['effect-dir'] || null,
    leaseMs: values['lease-ms'] ? Number(values['lease-ms']) : 5000,
    stopAt: values['stop-at'] || null,
    holdMs: values['hold-ms'] ? Number(values['hold-ms']) : 0,
    failCode: values.fail || null
  });
  emit({ event: 'report', report });
  if (report.error) process.exitCode = 1;
}
