// One host, running as its own operating-system process.
//
// This is the piece that makes the recovery claim honest. A drill that
// "kills" a host by dropping a function reference is not a crash: the
// process is still there, its memory is still there, and anything it did not
// write down is still recoverable from it. A drill that spawns a real
// process and kills it with SIGKILL has no such luxury: whatever the
// process knew and did not write down is gone, and the only way back is the
// database.
//
// The host is told, on the command line, what it is to be:
//
//   --mode=start        open the mission and stop at the named boundary
//   --mode=recover      take over a mission and finish it
//   --stop-at=<name>    the boundary to stop at
//
// The boundaries are the moments where a crash is interesting:
//
//   waiting_for_approval          the mission is open and nobody has said yes
//   after_approval_claim          the approval is claimed but not decided
//   after_approval_persisted      the approval is decided, nothing has run
//   after_effect_before_receipt   the effect happened, the receipt did not
//   during_charge                 a charge is written but not committed
//   during_audit                  an audit entry is written but not committed
//   after_effect_unkeyed          an effect that cannot be read back happened
//
// At a boundary the host either waits for the parent to kill it, or kills
// itself with SIGKILL at a point inside a transaction. It never shuts down
// gracefully: there is no flush, no close, no "save my work". That is the
// point.
//
// The credential and the session token are not arguments. A command line is
// visible to every process on the machine, so the database url and the token
// arrive in the environment, and the report carries neither.
//
// What this does not close: a process killed with SIGKILL does not lose its
// operating system's buffers of a socket, so a write the database has
// already received may still be committed. That is not a gap in the drill —
// it is the reality the recovery has to survive — but it does mean the
// boundaries are "the database may or may not have this", not "the database
// definitely does not have this". The drill therefore checks the database
// after every kill rather than assuming, and the assertions are about *one*
// of the outcome, not about a particular one. The controlled effect here is a
// directory of files, not a provider that bills: it proves the recovery
// discipline, and the external system in production has to have the same two
// properties for the result to hold.

import { parseArgs } from 'node:util';
import { connectPostgres } from '../postgres-client.mjs';
import { createHostedThreadStore } from './hosted-thread-store.mjs';
import { createHostedExecutionStore, planHash } from './hosted-execution-store.mjs';
import { createHostedIdentityStore } from '../hosted-identity-service.mjs';
import { createExternalEffectSink } from './external-effect.mjs';

const BOUNDARIES = Object.freeze([
  'waiting_for_approval',
  'after_approval_claim',
  'after_approval_persisted',
  'after_effect_before_receipt',
  'during_charge',
  'during_audit',
  'after_effect_unkeyed'
]);

const PLAN = Object.freeze({
  objective: 'measure "red blue"',
  steps: [
    { id: 'step-1', kind: 'tool', title: 'Measure', tool: 'text.stats', input: { text: 'red blue' } },
    { id: 'step-2', kind: 'approval', title: 'Confirm the measure', question: 'Run the measure?', risk: 'low' }
  ]
});

const CHARGE_MICRO = 2500;
const CHARGE_KEY = 'step-1';
const CHARGE_TOOL = 'text.stats';

// The signal the host sends itself at a boundary it must die at *inside* a
// transaction. A SIGKILL cannot be caught, so there is no shutdown path.
function dieNow() {
  process.kill(process.pid, 'SIGKILL');
}

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function runHost({
  databaseUrl,
  ca = null,
  mode = 'start',
  stopAt = null,
  actor,
  tenant,
  missionId,
  accountId,
  sessionToken = null,
  effectDirectory,
  effectMode = 'keyed',
  worker,
  leaseMs = 1000,
  holdMs = 0
} = {}) {
  const scope = { actor, tenant };
  const name = worker || mode;
  const effectKey = missionId + '-effect';
  const approval = missionId + '-approval';

  const report = {
    mode,
    stopAt,
    host: name,
    missionId,
    accountId,
    events: [],
    recovered: null,
    completed: false,
    claimRefused: false,
    reconciliationRequired: false,
    replay: null,
    error: null
  };
  const note = (event, detail) => {
    report.events.push({ event, detail: detail ?? null });
    emit({ event, detail: detail ?? null });
  };

  let client = null;
  try {
    client = await connectPostgres({
      url: databaseUrl,
      ca,
      applicationName: 'eternyx-agent-recovery-host-' + name
    });
    const threads = createHostedThreadStore({ client });
    const executions = createHostedExecutionStore({ client });
    const identities = createHostedIdentityStore({ client });
    const sink = createExternalEffectSink({ directory: effectDirectory });

    // The account. A revoked session must not open a mission, and a mission
    // belongs to the account that opened it.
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

    if (mode === 'start') {
      await threads.openThread(scope, { threadId: missionId, title: 'Durable state', objective: PLAN.objective });
      await threads.appendTurn(scope, missionId, { role: 'user', kind: 'goal', body: { title: 'Durable state', objective: PLAN.objective } });
      await threads.appendTurn(scope, missionId, { role: 'agent', kind: 'plan', body: { plan: PLAN } });
      await executions.open(scope, { missionId, accountId: account.id, plan: PLAN, approvalId: approval });
      await threads.setStatus(scope, missionId, 'waiting');
      await threads.appendTurn(scope, missionId, {
        role: 'system',
        kind: 'notice',
        body: { reason: 'APPROVAL_REQUIRED', approvalId: approval, question: 'Run the measure?' }
      });
      note('waiting_for_approval', { approvalId: approval });

      if (stopAt === 'waiting_for_approval') {
        // Wait to be killed. Nothing is flushed on the way out.
        await new Promise(() => {});
      }

      // Claim the approval. The claim is durable and the decision is not.
      await executions.claimApproval(scope, missionId, { worker: name, approvalId: approval, leaseMs });
      note('approval_claimed');
      if (stopAt === 'after_approval_claim') await new Promise(() => {});

      // Decide the approval. This is durable, and it is the decision the
      // second host will find.
      const claim = await executions.claim(scope, missionId, { owner: name, leaseMs });
      await executions.grantApproval(scope, missionId, {
        approvalId: approval,
        worker: name,
        fence: claim.fence
      });
      note('approval_persisted', { fence: claim.fence });
      if (stopAt === 'after_approval_persisted') await new Promise(() => {});

      // The controlled action. The intent is written first, so a crash from
      // here on leaves a record that says the effect may have happened.
      await executions.declareEffect(scope, missionId, { effectKey, mode: effectMode });
      const performed = await sink.perform({
        key: effectKey,
        mode: effectMode,
        kind: CHARGE_TOOL,
        payload: { text: 'red blue' }
      });
      note('effect_performed', { performed: performed.performed, mode: effectMode });
      if (stopAt === 'after_effect_before_receipt') await new Promise(() => {});
      if (stopAt === 'after_effect_unkeyed') await new Promise(() => {});

      await executions.storeReceipt(scope, missionId, {
        actionKey: 'effect',
        receipt: performed.receipt,
        worker: name,
        fence: claim.fence
      });
      note('receipt_stored');

      // The charge. The interrupt is the boundary: the row is written inside a
      // transaction and the host dies before the commit, so the database
      // rolls it back. What has to be proved is that the recovery does not
      // then charge the mission twice.
      const charged = await threads.charge(scope, missionId, {
        key: CHARGE_KEY,
        micro: CHARGE_MICRO,
        tool: CHARGE_TOOL,
        interrupt: stopAt === 'during_charge' ? () => { dieNow(); } : undefined
      });
      note('charge_recorded', { charged: charged.charged });
      if (stopAt === 'during_charge') await new Promise(() => {});

      const audited = await threads.audit(scope, missionId, {
        event: 'MISSION_COMPLETED',
        key: missionId + ':completed',
        data: { verdict: 'answered', turns: 3 },
        interrupt: stopAt === 'during_audit' ? () => { dieNow(); } : undefined
      });
      note('audit_recorded', { recorded: audited.recorded });
      if (stopAt === 'during_audit') await new Promise(() => {});

      await executions.transition(scope, missionId, 'approved', 'completed', {
        worker: name,
        fence: claim.fence
      });
      await threads.setStatus(scope, missionId, 'done');
      note('completed');
      report.completed = true;
    }

    if (mode === 'recover') {
      // Everything below is read out of the database. Nothing is carried in
      // from the process that died.
      const view = await executions.recoveryView(scope, missionId);
      note('recovered_state', {
        state: view.execution.state,
        planHash: view.execution.planHash,
        effect: view.effect.outcome,
        receipts: view.receipts.length
      });

      // The plan must be the plan it was given, and the mission must belong
      // to the account that is recovering it.
      if (planHash(view.execution.plan) !== view.execution.planHash) throw Error('PLAN_INTEGRITY_FAILED');
      if (view.execution.accountId !== account.id) throw Error('ACCOUNT_MISMATCH');
      if (view.execution.state === 'cancelled') throw Error('MISSION_CANCELLED');
      report.recovered = {
        state: view.execution.state,
        planIntegrity: true,
        accountOwned: true,
        pendingApproval: view.execution.state === 'pending_approval',
        effect: view.effect.outcome
      };
      if (view.execution.state === 'completed') {
        note('already_completed');
        report.completed = true;
      } else {
        // Take the mission over. The lease of the dead host has to have run
        // out, or the claim is refused: a live claim means somebody else is
        // working on it.
        const claim = await executions.claim(scope, missionId, { owner: name, leaseMs });
        if (!claim.claimed) {
          note('claim_refused', { reason: claim.reason, owner: claim.owner });
          report.claimRefused = true;
          report.claimRefusedReason = claim.reason;
          return report;
        }
        note('claimed', { fence: claim.fence });
        report.fence = claim.fence;

        if (holdMs > 0) {
          // The drill uses this to interrupt the host while it is working:
          // the database connection is killed underneath it and the host has
          // to survive that without a graceful shutdown. The mission is
          // claimed at this point and nothing has been done to it, which is
          // the state a second host has to take over from.
          note('holding', { ms: holdMs });
          await sleep(holdMs);
        }

        // The history of the mission must still be the history it was.
        const integrity = await threads.verify(scope, missionId);
        if (!integrity.ok) throw Error('HISTORY_NOT_VERIFIED');
        note('history_verified', { turns: integrity.turns });
        report.turns = integrity.turns;

        // Grant the approval through this host, if it has not been decided.
        let state = view.execution.state;
        if (state === 'pending_approval') {
          await executions.claimApproval(scope, missionId, { worker: name, approvalId: approval, leaseMs });
          await executions.grantApproval(scope, missionId, {
            approvalId: approval,
            worker: name,
            fence: claim.fence
          });
          state = 'approved';
          note('approval_granted');
        }

        // The effect. The intent is written first, so a crash from here on
        // leaves a record that says the effect may have happened.
        if (state === 'approved') {
          await executions.transition(scope, missionId, 'approved', 'executing', {
            worker: name,
            fence: claim.fence
          });
          state = 'executing';
        }

        const current = await executions.recoveryView(scope, missionId);
        if (current.effect.outcome === 'none') {
          // The action has not been declared yet, so it has not happened.
          // The intent is written first, so a crash from here on leaves a
          // record that says the effect may have happened.
          await executions.declareEffect(scope, missionId, { effectKey, mode: effectMode });
          const performed = await sink.perform({
            key: effectKey,
            mode: effectMode,
            kind: CHARGE_TOOL,
            payload: { text: 'red blue' }
          });
          note('effect_performed', { performed: performed.performed });
          await executions.storeReceipt(scope, missionId, {
            actionKey: 'effect',
            receipt: performed.receipt,
            worker: name,
            fence: claim.fence
          });
        } else if (current.effect.outcome === 'readback_required') {
          const read = await sink.readBack({ key: current.effect.key || effectKey, mode: current.effect.mode });
          if (read.found) {
            // The effect happened. It is not repeated: it is recorded.
            note('effect_already_performed');
            await executions.storeReceipt(scope, missionId, {
              actionKey: 'effect',
              receipt: read.receipt,
              worker: name,
              fence: claim.fence
            });
          } else {
            await executions.declareEffect(scope, missionId, { effectKey, mode: current.effect.mode || effectMode });
            const performed = await sink.perform({
              key: effectKey,
              mode: current.effect.mode || effectMode,
              kind: CHARGE_TOOL,
              payload: { text: 'red blue' }
            });
            note('effect_performed', { performed: performed.performed });
            await executions.storeReceipt(scope, missionId, {
              actionKey: 'effect',
              receipt: performed.receipt,
              worker: name,
              fence: claim.fence
            });
          }
        } else if (current.effect.outcome === 'uncertain') {
          // The effect cannot be read back. It may or may not have happened,
          // and repeating it would make it twice. The mission goes into
          // reconciliation instead.
          await executions.transition(scope, missionId, state, 'reconciliation_required', {
            worker: name,
            fence: claim.fence
          });
          note('reconciliation_required');
          report.reconciliationRequired = true;
          report.state = 'reconciliation_required';
          return report;
        } else if (current.effect.outcome === 'recorded') {
          note('effect_already_recorded');
        }

        // The charge and the audit. They are the mission's money and its
        // trail, and each is written under a key so a replay is one of them.
        const charged = await threads.charge(scope, missionId, { key: CHARGE_KEY, micro: CHARGE_MICRO, tool: CHARGE_TOOL });
        note('charge_recorded', { charged: charged.charged });
        const audited = await threads.audit(scope, missionId, {
          event: 'MISSION_COMPLETED',
          key: missionId + ':completed',
          data: { verdict: 'answered', turns: integrity.turns }
        });
        note('audit_recorded', { recorded: audited.recorded });

        await executions.transition(scope, missionId, 'executing', 'completed', {
          worker: name,
          fence: claim.fence
        });
        await threads.setStatus(scope, missionId, 'done');
        note('completed');
        report.completed = true;
        report.state = 'completed';
      }

      // The replays. The approval cannot be granted twice, the charge is not
      // charged twice, the audit entry is not recorded twice and the mission
      // cannot be run again.
      const currentClaim = await executions.currentClaim(scope, missionId);
      const fence = currentClaim ? currentClaim.fence : 0;
      const replayApproval = await executions.grantApproval(scope, missionId, {
        approvalId: approval,
        worker: name,
        fence
      }).then(
        value => ({ refused: false, value }),
        error => ({ refused: true, error: String(error.message || error) })
      );
      const staleFence = await executions.grantApproval(scope, missionId, {
        approvalId: approval,
        worker: name,
        fence: fence + 1
      }).then(
        () => ({ refused: false }),
        error => ({ refused: true, error: String(error.message || error) })
      );
      const replayCharge = await threads.charge(scope, missionId, { key: CHARGE_KEY, micro: CHARGE_MICRO, tool: CHARGE_TOOL });
      const replayAudit = await threads.audit(scope, missionId, {
        event: 'MISSION_COMPLETED',
        key: missionId + ':completed',
        data: { verdict: 'answered', turns: report.turns ?? 0 }
      });
      // The execution request, replayed. It is a conditional transition from
      // the state the mission was in while it ran, so a mission that is
      // already completed does not match and the request is refused. The
      // replay must not change the state of the mission: a replay that moved
      // the mission backwards would be a second run wearing a replay's
      // clothes.
      const replayExecution = await executions.transition(scope, missionId, 'executing', 'completed', {
        worker: name,
        fence
      }).then(
        () => ({ refused: false }),
        error => ({ refused: true, error: String(error.message || error) })
      );
      // The controlled action, replayed. A keyed effect that is already there
      // is not performed a second time.
      const replayEffect = await sink.perform({
        key: effectKey,
        mode: effectMode,
        kind: CHARGE_TOOL,
        payload: { text: 'red blue' }
      });
      report.replay = {
        approvalDuplicate: replayApproval.value?.duplicate === true,
        approvalRefused: replayApproval.refused,
        staleFenceRefused: staleFence.refused,
        staleFenceError: staleFence.error ?? null,
        chargeChargedAgain: replayCharge.charged === true,
        auditRecordedAgain: replayAudit.recorded === true,
        executionRefused: replayExecution.refused,
        executionError: replayExecution.error ?? null,
        effectPerformedAgain: replayEffect.performed === true
      };
      note('replayed', report.replay);
    }
  } catch (error) {
    report.error = String(error.message || error);
    note('error', { message: report.error });
  } finally {
    try { if (client) await client.close(); } catch { /* the process is going away anyway */ }
  }
  return report;
}

if (process.argv[1] && process.argv[1].endsWith('recovery-host.mjs')) {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string', default: 'start' },
      'stop-at': { type: 'string' },
      actor: { type: 'string' },
      tenant: { type: 'string' },
      mission: { type: 'string' },
      'account-id': { type: 'string' },
      'effect-dir': { type: 'string' },
      'effect-mode': { type: 'string', default: 'keyed' },
      worker: { type: 'string' },
      lease: { type: 'string', default: '1000' },
      hold: { type: 'string', default: '0' }
    }
  });
  const report = await runHost({
    databaseUrl: process.env.ETERNYX_RECOVERY_DATABASE_URL,
    ca: process.env.ETERNYX_RECOVERY_CA || null,
    mode: values.mode,
    stopAt: values['stop-at'] || null,
    actor: values.actor,
    tenant: values.tenant,
    missionId: values.mission,
    accountId: values['account-id'],
    sessionToken: process.env.ETERNYX_RECOVERY_SESSION_TOKEN || null,
    effectDirectory: values['effect-dir'],
    effectMode: values['effect-mode'],
    worker: values.worker,
    leaseMs: Number(values.lease),
    holdMs: Number(values.hold)
  });
  emit({ event: 'report', report });
  if (report.error) process.exitCode = 1;
}

export { BOUNDARIES };
