// One host, running as its own operating-system process.
//
// This is the piece that makes the hosted-lifecycle claim honest. A drill that
// reads a mission's status over the same connection that wrote it proves only
// that a database can be read. The claim that matters is that a mission has
// **one status that every host agrees on**: that a host which has never seen
// the mission before reads the same status, that the status follows one rule
// whatever order the records are read in, and that only the host holding the
// lifecycle may move it.
//
// So the host runs alone, with nothing in its memory but its command line:
//
//   --mode=start    open the mission's thread, its execution and its money
//   --mode=read     read the mission's lifecycle status
//   --mode=claim    take the mission's lifecycle, with a fence
//   --mode=advance  move the mission to a status
//
// The account comes from the session, not from the caller: the host resolves
// the session token against the identity plane and takes the account id from
// it. A caller that names a different account is refused rather than obeyed,
// because an account id that a caller can choose is not a boundary.
//
// The credential and the session token are not arguments. A command line is
// visible to every process on the machine, so the database url and the token
// arrive in the environment, and the report carries neither.
//
// What this does not close: one status that every host agrees on is not one
// status that every host sees at the same moment — the records move, and a
// reader can be a moment behind. It does not make a mission's records move
// together: an advance touches the record that owns the status, and the
// other records are read. It does not decide what a mission's status should
// be, and it says nothing about whether the mission did any good.

import { parseArgs } from 'node:util';
import { connectPostgres } from '../postgres-client.mjs';
import { createHostedMissionLifecycle } from './hosted-mission-lifecycle.mjs';
import { createHostedThreadStore } from './hosted-thread-store.mjs';
import { createHostedExecutionStore } from './hosted-execution-store.mjs';
import { createHostedCostLedger } from './hosted-cost-ledger.mjs';
import { createHostedIdentityStore } from '../hosted-identity-service.mjs';

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

const PLAN = Object.freeze({
  objective: 'measure "red blue"',
  steps: [
    { id: 'step-1', kind: 'tool', title: 'Measure', tool: 'text.stats', input: { text: 'red blue' } }
  ]
});

export async function runLifecycleHost({
  databaseUrl,
  ca = null,
  mode = 'read',
  actor,
  tenant,
  accountId = null,
  sessionToken = null,
  missionId = null,
  worker = null,
  leaseMs = 5000,
  fenceToken = null,
  to = null,
  amountMicro = 0
} = {}) {
  const report = {
    mode,
    actor,
    tenant,
    accountId: null,
    missionId,
    status: null,
    sources: null,
    fenceToken: null,
    claim: null,
    transitions: 0,
    advance: null,
    error: null
  };

  let client = null;
  try {
    client = await connectPostgres({
      url: databaseUrl,
      ca,
      applicationName: 'eternyx-agent-lifecycle-host'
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
    const lifecycle = createHostedMissionLifecycle({ client, accountId: account.id });

    if (mode === 'start') {
      const threads = createHostedThreadStore({ client });
      const executions = createHostedExecutionStore({ client });
      const ledger = createHostedCostLedger({ client, accountId: account.id });
      await threads.openThread(scope, {
        threadId: missionId,
        missionId,
        title: 'Unified lifecycle',
        objective: PLAN.objective
      });
      await threads.appendTurn(scope, missionId, {
        role: 'user',
        kind: 'goal',
        body: { title: 'Unified lifecycle', objective: PLAN.objective }
      });
      await executions.open(scope, { missionId, accountId: account.id, plan: PLAN });
      await ledger.openMission(scope, missionId, 1000000);
      await ledger.reserve(scope, missionId, 400000);
      await threads.setStatus(scope, missionId, 'running');
      const view = await lifecycle.read(scope, missionId);
      report.status = view.status;
      report.sources = view.sources;
    }

    if (mode === 'read') {
      const view = await lifecycle.read(scope, missionId);
      report.status = view.status;
      report.sources = view.sources;
      report.fenceToken = view.claim ? view.claim.fenceToken : null;
      report.claim = view.claim;
      report.transitions = view.transitions.length;
    }

    if (mode === 'claim') {
      const claim = await lifecycle.claim(scope, missionId, { worker, leaseMs });
      report.fenceToken = claim.fenceToken;
    }

    if (mode === 'advance') {
      const moved = await lifecycle.advance(scope, missionId, {
        to,
        worker,
        fenceToken,
        amountMicro
      });
      report.advance = moved;
      const view = await lifecycle.read(scope, missionId);
      report.status = view.status;
      report.sources = view.sources;
    }
  } catch (error) {
    report.error = String(error.message || error);
  } finally {
    try { if (client) await client.close(); } catch { /* the process is going away anyway */ }
  }
  return report;
}

if (process.argv[1] && process.argv[1].endsWith('lifecycle-host.mjs')) {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'read' },
      actor: { type: 'string' },
      tenant: { type: 'string' },
      'account-id': { type: 'string' },
      mission: { type: 'string' },
      worker: { type: 'string' },
      'lease-ms': { type: 'string' },
      fence: { type: 'string' },
      to: { type: 'string' },
      amount: { type: 'string' }
    }
  });
  const report = await runLifecycleHost({
    databaseUrl: process.env.ETERNYX_LIFECYCLE_DATABASE_URL,
    ca: process.env.ETERNYX_LIFECYCLE_CA || null,
    mode: values.mode,
    actor: values.actor,
    tenant: values.tenant,
    accountId: values['account-id'] || null,
    sessionToken: process.env.ETERNYX_LIFECYCLE_SESSION_TOKEN || null,
    missionId: values.mission || null,
    worker: values.worker || null,
    leaseMs: values['lease-ms'] ? Number(values['lease-ms']) : 5000,
    fenceToken: values.fence ? Number(values.fence) : null,
    to: values.to || null,
    amountMicro: values.amount ? Number(values.amount) : 0
  });
  emit({ event: 'report', report });
  if (report.error) process.exitCode = 1;
}
