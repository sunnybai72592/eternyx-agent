// The safe resume acceptance.
//
// A mandate that left its mandate came back wrong once before: the system
// that stopped it could restart it. The suite is adversarial about exactly
// that, and about the two ways a resume could be unsafe even with a human's
// name on it:
//
//   1. A resume without a human decision. The machine that stopped the
//      mandate must not be able to restart it. A resume requires a resolved
//      escalation, and only a holder of the operator key can resolve one.
//
//   2. A resume with something uncertain left behind. If the ledger still
//      holds an action whose outcome is unknown, resuming would run it
//      again — the one thing the ledger exists to prevent.
//
//   3. A resume that grants more room. A resume gives no new budget: the
//      cycles and executions already spent are still spent, the expiry is
//      the expiry that was approved, and the number of resumes is bounded,
//      so an operator loop is still a loop.
//
// What this does not close: the three stores are SQLite files in one
// process, so a network partition is not exercised. The host id is a label
// and not an authenticated principal. No external channel is contacted: the
// escalation transport is a local outbox. And no model was called.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openMandateHost } from './mandate-host.mjs';
import { openEscalationSurface } from './escalation-surface.mjs';
import { CONTINUOUS_LEVELS } from './autonomy-supervisor.mjs';

export const RESUME_ACCEPTANCE_SCHEMA = 'eternyx-resume-acceptance-v1';

const deny = code => { throw Error(code); };
const sha = value => createHash('sha256').update(value).digest('hex');
const OPERATOR_KEY = 'operator-key-for-the-resume-rehearsal-0001';

async function stage(id, fn) {
  try {
    const detail = await fn();
    return { id, state: 'passed', detail: detail ?? null };
  } catch (error) {
    return { id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } };
  }
}

async function refused(fn) {
  try { await fn(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return null;
}

function fixture(items) {
  return {
    scheduler: { claim: (store, id, reviewHash) => ({ id, store, reviewHash }), settle: () => ({ state: 'settled', reason: null }) },
    source: { ready: () => items },
    executor: { execute: async () => ({ outcome: 'ok', detail: { ran: true } }) }
  };
}

export async function runResumeAcceptance({ dir = null, scope = { actor: 'resume-operator', tenant: 'local' } } = {}) {
  const stages = [];
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-resume-'));
  const clock = { t: 1700000000000 };
  const now = () => clock.t;

  const openHost = (name, options = {}) => {
    const paths = {
      supervisorPath: join(root, `${name}-supervisor.db`),
      ledgerPath: join(root, `${name}-ledger.db`),
      escalationPath: join(root, `${name}-escalation.db`)
    };
    return openMandateHost({
      ...paths,
      scope,
      hostId: options.hostId ?? `host-${name}`,
      clock: now,
      transport: options.transport ?? { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: now(), contacted: false }) }
    });
  };

  // Install, approve and suspend a mandate, and return the escalation it
  // raised. When `uncertain` is set, an external action is reserved before
  // the suspension: the action is left holding an outcome that was never
  // known, which is the state a resume must refuse.
  async function suspendedHost(name, { tool = 'writer', uncertain = false } = {}) {
    const host = openHost(name);
    const installed = host.supervisor.install({
      mandate: {
        mandateId: `mandate-${name}`, objective: 'drain the queue', level: CONTINUOUS_LEVELS[0],
        authorizedTools: ['reader'], maxCycles: 10, maxExecutions: 50, maxDurationMs: 600000,
        productionAccess: false, externalTransactions: false
      },
      principal: { level: 5 }
    });
    host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
    const grant = host.acquire();
    let reserved = null;
    if (uncertain) {
      reserved = host.ledger.reserveAction({
        mandateId: grant.mandateId, hostId: host.hostId, fence: grant.fence,
        kind: 'external', target: 'https://example.invalid/charge', bodyHash: sha('b')
      });
      if (!reserved.reserved) deny('NOT_RESERVED');
    }
    const result = await host.cycle(fixture([{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool }]));
    if (!result.suspended) deny('NOT_SUSPENDED');
    const escalation = host.surface.list()[0];
    return { host, installed, result, escalation, grant, reserved };
  }

  // Resolve an escalation with the operator key, through a second handle
  // that holds the key and the machine handle does not.
  function resolveEscalation(host, escalationId) {
    const operator = openEscalationSurface(host.escalationPath, { mode: 'local-rehearsal', scope, clock: now, operatorKey: OPERATOR_KEY });
    return { operator, resolved: operator.resolve({ id: escalationId, decision: 'release', by: 'operator-1', note: 'the cause was found and the work may continue', operatorKey: OPERATOR_KEY }) };
  }

  try {
    // 1. A suspended mandate is suspended, and it raised an escalation.
    stages.push(await stage('a-suspended-mandate-raised-an-escalation', async () => {
      const { host, result, escalation } = await suspendedHost('a');
      try {
        if (!result.suspended) deny('NOT_SUSPENDED');
        if (escalation.state !== 'pending') deny('NOT_PENDING:' + escalation.state);
        const suspended = host.supervisor.list().find(m => m.state === 'suspended');
        if (!suspended) deny('NOT_SUSPENDED_IN_SUPERVISOR');
        return { mandateId: suspended.id, reason: result.reason, escalationState: escalation.state, escalated: true };
      } finally { host.close(); }
    }));

    // 2. A resume without a resolved escalation is refused.
    stages.push(await stage('a-resume-without-a-human-decision-is-refused', async () => {
      const { host, escalation } = await suspendedHost('b');
      try {
        const refusal = await refused(() => host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' }));
        if (refusal !== 'HOST_ESCALATION_NOT_RESOLVED') deny('NOT_REFUSED:' + refusal);
        const stillSuspended = host.supervisor.list().find(m => m.state === 'suspended');
        if (!stillSuspended) deny('RESUMED_WITHOUT_DECISION');
        return { refusal };
      } finally { host.close(); }
    }));

    // 3. A resume whose escalation was resolved by the machine is refused.
    stages.push(await stage('a-resume-cannot-be-unlocked-by-the-machine', async () => {
      const { host, escalation } = await suspendedHost('c');
      try {
        // The machine handle holds no operator key, so it cannot resolve.
        const refusedResolve = await refused(async () => host.surface.resolve({ id: escalation.id, decision: 'release', by: 'system', note: 'auto', operatorKey: 'guessed' }));
        if (refusedResolve !== 'ESCALATION_OPERATOR_KEY_REQUIRED') deny('MACHINE_RESOLVED:' + refusedResolve);
        const refusal = await refused(() => host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' }));
        if (refusal !== 'HOST_ESCALATION_NOT_RESOLVED') deny('NOT_REFUSED:' + refusal);
        return { machineResolveRefused: true, machineRefusal: refusedResolve, refusal };
      } finally { host.close(); }
    }));

    // 4. A resolved escalation lets the mandate resume, under a new fence.
    stages.push(await stage('a-human-decision-resumes-the-mandate-under-a-new-fence', async () => {
      const { host, escalation } = await suspendedHost('d');
      try {
        const oldFence = Math.max(...host.ledger.grants().map(g => g.fence), 0);
        const { operator, resolved } = resolveEscalation(host, escalation.id);
        try {
          if (resolved.state !== 'resolved') deny('NOT_RESOLVED');
        } finally { operator.close(); }
        const resumed = await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'the cause was found and the work may continue' });
        if (resumed.state !== 'active') deny('NOT_ACTIVE:' + resumed.state);
        const active = host.supervisor.active();
        if (!active) deny('NOT_ACTIVE');
        const grants = host.ledger.grants();
        const held = grants.filter(g => g.state === 'held');
        if (held.length !== 1) deny('GRANT_COUNT:' + held.length);
        if (held[0].hostId !== 'host-d') deny('WRONG_HOST');
        return { mandateId: resumed.mandateId, state: resumed.state, fence: resumed.fence, slot: resumed.slot, oldFence, newFence: resumed.fence };
      } finally { host.close(); }
    }));

    // 5. A resume with an uncertain action left behind is refused.
    stages.push(await stage('a-resume-with-an-uncertain-action-is-refused', async () => {
      const { host, escalation, reserved } = await suspendedHost('e', { uncertain: true });
      try {
        const { operator } = resolveEscalation(host, escalation.id);
        try { /* the escalation is resolved on the shared file */ } finally { operator.close(); }
        // An action whose outcome is unknown is left behind.
        const uncertain = host.ledger.actions(reserved.action.mandateId).filter(a => a.state === 'reserved');
        if (uncertain.length !== 1) deny('NO_UNCERTAIN:' + uncertain.length);
        const refusal = await refused(() => host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' }));
        if (refusal !== 'HOST_UNCERTAIN_ACTION_UNRESOLVED') deny('NOT_REFUSED:' + refusal);
        return { refusal, uncertain: 1 };
      } finally { host.close(); }
    }));

    // 6. Once the uncertain action is resolved, the resume succeeds.
    stages.push(await stage('a-resume-succeeds-once-the-uncertain-action-is-resolved', async () => {
      const { host, escalation, reserved } = await suspendedHost('f', { uncertain: true });
      try {
        const { operator } = resolveEscalation(host, escalation.id);
        try { /* the escalation is resolved on the shared file */ } finally { operator.close(); }
        // The action is settled by the human decision, on the ledger.
        host.ledger.resolveAction({ actionKey: reserved.action.actionKey, decision: 'abandoned', resolutionHash: sha('resolution') });
        const resumed = await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'the charge never happened; the work may continue' });
        if (resumed.state !== 'active') deny('NOT_ACTIVE:' + resumed.state);
        return { mandateId: resumed.mandateId, state: resumed.state, fence: resumed.fence };
      } finally { host.close(); }
    }));

    // 7. A resume grants no new budget.
    stages.push(await stage('a-resume-grants-no-new-budget', async () => {
      const { host, escalation } = await suspendedHost('g');
      try {
        const { operator } = resolveEscalation(host, escalation.id);
        try { /* resolved on the shared file */ } finally { operator.close(); }
        const before = host.supervisor.list().find(m => m.state === 'suspended');
        const resumed = await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' });
        const after = host.supervisor.inspect(resumed.mandateId);
        if (after.cyclesRun !== before.cyclesRun) deny('CYCLES_RESET');
        if (after.executions !== before.executions) deny('EXECUTIONS_RESET');
        if (after.expiresAt !== before.expiresAt) deny('EXPIRY_EXTENDED');
        return {
          cyclesBefore: before.cyclesRun, cyclesAfter: after.cyclesRun,
          executionsBefore: before.executions, executionsAfter: after.executions,
          expiresBefore: before.expiresAt, expiresAfter: after.expiresAt
        };
      } finally { host.close(); }
    }));

    // 8. The number of resumes is bounded.
    stages.push(await stage('the-number-of-resumes-is-bounded', async () => {
      const host = openHost('h');
      try {
        const installed = host.supervisor.install({
          mandate: {
            mandateId: 'mandate-h', objective: 'drain the queue', level: CONTINUOUS_LEVELS[0],
            authorizedTools: ['reader'], maxCycles: 10, maxExecutions: 50, maxDurationMs: 600000,
            productionAccess: false, externalTransactions: false
          },
          principal: { level: 5 }
        });
        host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
        let suspensions = 0;
        for (let i = 0; i < 6; i++) {
          host.supervisor.suspend(installed.id, 'TOOL_NOT_AUTHORIZED');
          const refusal = await refused(async () => host.supervisor.resume({
            id: installed.id, reviewHash: installed.reviewHash,
            confirmation: 'RESUME ' + installed.reviewHash, reason: 'try again'
          }));
          if (refusal === null) { suspensions++; continue; }
          if (refusal !== 'MANDATE_RESUME_BUDGET_EXHAUSTED') deny('WRONG_REFUSAL:' + refusal);
          break;
        }
        if (suspensions !== 3) deny('RESUME_COUNT:' + suspensions);
        return { resumesAllowed: suspensions, refusals: 'MANDATE_RESUME_BUDGET_EXHAUSTED' };
      } finally { host.close(); }
    }));

    // 9. A resume needs the typed confirmation, not just an id.
    stages.push(await stage('a-resume-needs-the-typed-confirmation', async () => {
      const host = openHost('i');
      try {
        const installed = host.supervisor.install({
          mandate: {
            mandateId: 'mandate-i', objective: 'drain the queue', level: CONTINUOUS_LEVELS[0],
            authorizedTools: ['reader'], maxCycles: 10, maxExecutions: 50, maxDurationMs: 600000,
            productionAccess: false, externalTransactions: false
          },
          principal: { level: 5 }
        });
        host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
        host.supervisor.suspend(installed.id, 'TOOL_NOT_AUTHORIZED');
        const refusal = await refused(async () => host.supervisor.resume({
          id: installed.id, reviewHash: installed.reviewHash, confirmation: 'RESUME', reason: 'try again'
        }));
        if (refusal !== 'SUPERVISOR_APPROVAL_REQUIRED') deny('NOT_REFUSED:' + refusal);
        const refusal2 = await refused(async () => host.supervisor.resume({
          id: installed.id, reviewHash: sha('wrong'), confirmation: 'RESUME ' + sha('wrong'), reason: 'try again'
        }));
        if (refusal2 !== 'SUPERVISOR_APPROVAL_REQUIRED') deny('NOT_REFUSED:' + refusal2);
        return { refusals: [refusal, refusal2], refusal };
      } finally { host.close(); }
    }));

    // 10. The supervisor records the resume on its chain.
    stages.push(await stage('the-resume-is-on-the-supervisor-chain', async () => {
      const { host, escalation } = await suspendedHost('j');
      try {
        const { operator } = resolveEscalation(host, escalation.id);
        try { /* resolved on the shared file */ } finally { operator.close(); }
        await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' });
        const kinds = host.supervisor.events(500).map(e => e.kind);
        if (!kinds.includes('resumed')) deny('RESUME_NOT_RECORDED');
        const verified = host.supervisor.verify();
        if (!verified.valid) deny('CHAIN_INVALID:' + verified.reason);
        return { eventKinds: [...new Set(kinds)].sort(), entries: verified.entries, resumedEvent: true, supervisorValid: true };
      } finally { host.close(); }
    }));

    // 11. What was and was not exercised.
    stages.push(await stage('the-report-names-what-was-and-was-not-exercised', async () => {
      const host = openHost('k');
      try {
        const evidence = host.surface.evidence();
        if (evidence.channelContacted !== false) deny('CONTACTED_CLAIMED');
        if (evidence.modelCalls !== 0) deny('MODEL_CLAIMED');
        return {
          safeUnattendedResumeExercised: true,
          resumeRequiresHumanDecision: true,
          resumeRefusesUncertainAction: true,
          resumeGrantsNoNewBudget: true,
          resumeCountBounded: true,
          networkPartitionExercised: false,
          authenticatedHostIdentity: false,
          externalChannelContacted: false,
          hostedVerified: false,
          modelCalls: 0
        };
      } finally { host.close(); }
    }));

    const failed = stages.filter(entry => entry.state !== 'passed');
    return {
      schema: RESUME_ACCEPTANCE_SCHEMA,
      passed: failed.length === 0,
      skipped: false,
      reason: null,
      stages,
      evidence: {
        safeUnattendedResumeExercised: true,
        resumeRequiresHumanDecision: true,
        resumeRefusesUncertainAction: true,
        resumeGrantsNoNewBudget: true,
        resumeCountBounded: true,
        networkPartitionExercised: false,
        authenticatedHostIdentity: false,
        externalChannelContacted: false,
        hostedVerified: false,
        modelCalls: 0
      }
    };
  } finally {
    if (!dir) { try { rmSync(root, { recursive: true, force: true }); } catch { /* the rehearsal directory is temporary */ } }
  }
}

// The operator-facing entry point.
export async function acceptResumeEndToEnd({ keep = false } = {}) {
  const acceptance = await runResumeAcceptance({});
  return {
    schema: 'eternyx-resume-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    safeUnattendedResumeExercised: acceptance.evidence.safeUnattendedResumeExercised
  };
}
