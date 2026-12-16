import { createHash } from 'node:crypto';
import { validatePlan, planDigest, MAX_PLAN_STEPS } from './plan.mjs';

// The orchestrator is the Muse-class loop: intake, expectation, plan, execute,
// approve, outcome. It is deliberately small and dependency-injected so every
// seam can be replaced without touching the loop:
//
//   store     durable thread history (thread-store.mjs)
//   gateway   plan author (model-gateway.mjs)
//   executor  step effect and receipt (executor.mjs)
//
// What it guarantees:
//   * The expectation contract is written to the thread *before* the plan, so
//     the user's stated boundaries are on record first.
//   * The plan is validated before any step runs, and recorded with its digest.
//   * A step succeeds only when the executor returns a verified receipt. The
//     orchestrator never reads a success claim from a plan.
//   * An approval step pauses the thread. Resuming requires an exact, one-use
//     typed confirmation derived from the plan digest and the step id, and a
//     waiting thread can be claimed by exactly one resume.
//   * An unregistered integration ends in `waiting`, never in `done`.
//   * Every transition is appended to the hash-chained thread, so the run can
//     be replayed and re-verified.

const deny = code => { throw Error(code); };
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const scopeOK = v => exact(v, ['actor', 'tenant']) && label(v.actor) && label(v.tenant);

function checkStore(store) {
  if (store === null || typeof store !== 'object') deny('INVALID_MUSE_STORE');
  for (const name of ['openThread', 'thread', 'turns', 'appendTurn', 'transition', 'setStatus']) {
    if (typeof store[name] !== 'function') deny('INVALID_MUSE_STORE');
  }
  return store;
}
function checkGateway(gateway) {
  if (gateway === null || typeof gateway !== 'object' || typeof gateway.propose !== 'function') deny('INVALID_MUSE_GATEWAY');
  return gateway;
}
function checkExecutor(executor) {
  if (executor === null || typeof executor !== 'object' || typeof executor.execute !== 'function' || typeof executor.catalog !== 'function') deny('INVALID_MUSE_EXECUTOR');
  return executor;
}

// The approval id binds one decision to one step of one exact plan, so an
// approval cannot be replayed on a different step or after the plan changed.
function approvalIdFor(digest, stepId) {
  return createHash('sha256').update(digest + '\n' + stepId).digest('hex');
}

// The expectation contract: what will be attempted, what "done" means, and
// what will be asked before it happens. It is deterministic and honest about
// the current boundary, so the user is never promised an integration that is
// not registered.
export function expectationFor(objective) {
  return Object.freeze({
    objective,
    attempt: 'plan the goal into reviewed steps and run only capabilities an operator has registered',
    done: 'every planned step completes and every tool receipt verifies independently',
    ask: 'before any external integration or side-effecting action',
    boundaries: Object.freeze([
      'deterministic local tools only',
      'no network, credential or external write without a registered integration'
    ])
  });
}

export function createMuse({ store, gateway, executor, clock = Date.now, maxSteps = MAX_PLAN_STEPS } = {}) {
  const history = checkStore(store);
  const plans = checkGateway(gateway);
  const effects = checkExecutor(executor);
  if (typeof clock !== 'function') deny('INVALID_MUSE_CONFIG');
  if (!integer(maxSteps, 1, MAX_PLAN_STEPS)) deny('INVALID_MUSE_CONFIG');

  function append(scope, threadId, role, kind, body) {
    return history.appendTurn(scope, threadId, { role, kind, body });
  }

  // Idempotent intake: the same thread id in the same scope returns the same
  // thread, and the goal turn is written exactly once.
  function start(scope, input) {
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!exact(input, ['threadId', 'title', 'objective'])) deny('INVALID_MUSE_INPUT');
    const existing = history.thread(scope, input.threadId);
    if (existing) return Object.freeze({ thread: existing, turns: history.turns(scope, input.threadId) });
    const created = history.openThread(scope, input);
    append(scope, created.threadId, 'user', 'goal', { title: created.title, objective: created.objective });
    return Object.freeze({ thread: history.thread(scope, created.threadId), turns: history.turns(scope, created.threadId) });
  }

  function fail(scope, threadId, stepId, code) {
    append(scope, threadId, 'system', 'failure', stepId ? { stepId, code } : { code });
    history.setStatus(scope, threadId, 'failed');
    return Object.freeze({ status: 'failed', threadId, stepId: stepId ?? null, code, thread: history.thread(scope, threadId) });
  }

  // Execute a validated plan from an index. `run` starts at 0; `resume` starts
  // after the approved step and carries the receipts already earned.
  async function executeFrom(scope, threadId, plan, digest, startIndex, evidence) {
    for (let i = startIndex; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      if (step.kind === 'approval') {
        const approvalId = approvalIdFor(digest, step.id);
        append(scope, threadId, 'system', 'notice', {
          reason: 'APPROVAL_REQUIRED',
          stepId: step.id,
          question: step.question,
          risk: step.risk,
          planDigest: digest,
          approvalId
        });
        history.setStatus(scope, threadId, 'waiting');
        return Object.freeze({ status: 'waiting', threadId, reason: 'APPROVAL_REQUIRED', approvalId, stepId: step.id, question: step.question, risk: step.risk, thread: history.thread(scope, threadId) });
      }
      if (step.kind === 'integration') {
        append(scope, threadId, 'agent', 'notice', {
          stepId: step.id,
          reason: 'INTEGRATION_REQUIRED',
          capability: step.capability,
          input: step.input
        });
        history.setStatus(scope, threadId, 'waiting');
        return Object.freeze({ status: 'waiting', threadId, stepId: step.id, capability: step.capability, reason: 'INTEGRATION_REQUIRED', thread: history.thread(scope, threadId) });
      }
      if (step.kind === 'respond') {
        append(scope, threadId, 'agent', 'outcome', { text: step.text, evidence, digest });
        history.setStatus(scope, threadId, 'done');
        return Object.freeze({ status: 'done', threadId, text: step.text, evidence: Object.freeze(evidence), thread: history.thread(scope, threadId) });
      }
      // step.kind === 'tool' — validation has already excluded anything else.
      let result;
      try {
        result = await effects.execute(scope, step);
      } catch (e) {
        return fail(scope, threadId, step.id, String(e?.message ?? 'EXECUTION_FAILED'));
      }
      if (!result || result.status !== 'verified' || !result.receipt) {
        return fail(scope, threadId, step.id, 'RECEIPT_UNVERIFIED');
      }
      if (result.receipt.taskId !== step.id || result.receipt.tool !== step.tool) {
        return fail(scope, threadId, step.id, 'RECEIPT_MISMATCH');
      }
      evidence.push(Object.freeze({
        stepId: step.id,
        tool: step.tool,
        status: 'verified',
        outputHash: result.receipt.outputHash
      }));
      append(scope, threadId, 'tool', 'tool', { stepId: step.id, tool: step.tool, status: 'verified', receipt: result.receipt });
    }

    // validatePlan guarantees a terminal last step, so this is unreachable for
    // a validated plan; it is a refusal, not a silent success.
    return fail(scope, threadId, null, 'INVALID_PLAN_TERMINAL');
  }

  // Run an intake thread to a terminal state. Returns a small result the caller
  // can render; the full record is the thread history.
  async function run(scope, threadId) {
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    const thread = history.thread(scope, threadId);
    if (!thread) deny('THREAD_NOT_FOUND');
    if (thread.status !== 'open') deny('THREAD_NOT_OPEN');

    history.transition(scope, threadId, 'open', 'running');
    const expectation = expectationFor(thread.objective);
    append(scope, threadId, 'system', 'expectation', expectation);

    let plan;
    try {
      plan = await plans.propose({ objective: thread.objective, expectation, tools: effects.catalog() });
    } catch (e) {
      return fail(scope, threadId, null, String(e?.message ?? 'PLAN_FAILED'));
    }
    try {
      plan = validatePlan(plan, { maxSteps });
    } catch (e) {
      return fail(scope, threadId, null, String(e?.message ?? 'INVALID_PLAN'));
    }

    const digest = planDigest(plan);
    append(scope, threadId, 'agent', 'plan', { objective: plan.objective, steps: plan.steps, digest });
    return executeFrom(scope, threadId, plan, digest, 0, []);
  }

  function pendingApproval(scope, threadId) {
    const turns = history.turns(scope, threadId);
    const notice = [...turns].reverse().find(turn => turn.kind === 'notice' && turn.body?.reason === 'APPROVAL_REQUIRED');
    const planTurn = [...turns].reverse().find(turn => turn.kind === 'plan');
    return { turns, notice, planTurn };
  }

  // Approve a pending step and continue. The confirmation is exactly
  // `APPROVE <approvalId>`; anything else is refused before the thread moves.
  async function resume(scope, threadId, input) {
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    if (!exact(input, ['approvalId', 'confirmation'])) deny('INVALID_MUSE_INPUT');
    if (typeof input.approvalId !== 'string' || typeof input.confirmation !== 'string' || input.confirmation.length > 96) deny('INVALID_MUSE_INPUT');
    const thread = history.thread(scope, threadId);
    if (!thread) deny('THREAD_NOT_FOUND');
    if (thread.status !== 'waiting') deny('THREAD_NOT_WAITING');
    const { turns, notice, planTurn } = pendingApproval(scope, threadId);
    if (!notice || !planTurn) deny('APPROVAL_NOT_FOUND');
    if (input.approvalId !== notice.body.approvalId) deny('APPROVAL_MISMATCH');
    if (input.confirmation !== 'APPROVE ' + notice.body.approvalId) deny('INVALID_CONFIRMATION');

    let plan;
    try {
      plan = validatePlan({ objective: planTurn.body.objective, steps: planTurn.body.steps }, { maxSteps });
    } catch {
      return fail(scope, threadId, notice.body.stepId, 'INVALID_PLAN');
    }
    const digest = planDigest(plan);
    if (digest !== planTurn.body.digest || digest !== notice.body.planDigest) deny('PLAN_TAMPERED');
    const index = plan.steps.findIndex(step => step.id === notice.body.stepId);
    if (index < 0 || plan.steps[index].kind !== 'approval') deny('APPROVAL_NOT_FOUND');

    // One atomic claim: a second concurrent or replayed resume loses here.
    history.transition(scope, threadId, 'waiting', 'running');
    append(scope, threadId, 'system', 'notice', { reason: 'APPROVAL_GRANTED', stepId: notice.body.stepId, approvalId: notice.body.approvalId });

    const evidence = [];
    for (const turn of turns) {
      if (turn.kind === 'tool' && turn.body?.receipt) {
        evidence.push(Object.freeze({ stepId: turn.body.stepId, tool: turn.body.tool, status: turn.body.status, outputHash: turn.body.receipt.outputHash }));
      }
    }
    return executeFrom(scope, threadId, plan, digest, index + 1, evidence);
  }

  // Refuse a pending step. The confirmation is exactly `DENY <approvalId>`.
  async function reject(scope, threadId, input) {
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    if (!exact(input, ['approvalId', 'confirmation'])) deny('INVALID_MUSE_INPUT');
    if (typeof input.approvalId !== 'string' || typeof input.confirmation !== 'string' || input.confirmation.length > 96) deny('INVALID_MUSE_INPUT');
    const thread = history.thread(scope, threadId);
    if (!thread) deny('THREAD_NOT_FOUND');
    if (thread.status !== 'waiting') deny('THREAD_NOT_WAITING');
    const { notice } = pendingApproval(scope, threadId);
    if (!notice) deny('APPROVAL_NOT_FOUND');
    if (input.approvalId !== notice.body.approvalId) deny('APPROVAL_MISMATCH');
    if (input.confirmation !== 'DENY ' + notice.body.approvalId) deny('INVALID_CONFIRMATION');

    history.transition(scope, threadId, 'waiting', 'running');
    append(scope, threadId, 'system', 'notice', { reason: 'APPROVAL_DENIED', stepId: notice.body.stepId, approvalId: notice.body.approvalId });
    history.setStatus(scope, threadId, 'failed');
    return Object.freeze({ status: 'failed', threadId, code: 'APPROVAL_DENIED', stepId: notice.body.stepId, thread: history.thread(scope, threadId) });
  }

  async function startAndRun(scope, input) {
    const started = start(scope, input);
    return run(scope, started.thread.threadId);
  }

  function status(scope, threadId) {
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    const thread = history.thread(scope, threadId);
    if (!thread) return null;
    return Object.freeze({ thread, turns: history.turns(scope, threadId) });
  }

  return Object.freeze({ start, run, startAndRun, resume, reject, status });
}
