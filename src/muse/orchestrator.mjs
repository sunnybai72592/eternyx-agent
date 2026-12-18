import { createHash } from 'node:crypto';
import { validatePlan, planDigest, MAX_PLAN_STEPS } from './plan.mjs';
import { deriveContract, assessOutcome } from './outcome.mjs';
import { deriveScope, checkActionScope, actionScope } from './scope.mjs';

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
//   * Reaching a `respond` step is *not* success. The outcome of a run is
//     decided by one authoritative check (outcome.mjs): the user's own words
//     are turned into a reviewed contract at intake, the receipts are
//     re-verified against the plan that authorised them, and the reply is
//     checked against the evidence instead of being believed. The verdict
//     (`answered`, `verified`, `partial`, `waiting`, `blocked`, `failed`) is
//     reported next to the lifecycle status, and the two never stand in for
//     each other.
//   * An approval step pauses the thread. Resuming requires an exact, one-use
//     typed confirmation derived from the plan digest and the step id, and a
//     waiting thread can be claimed by exactly one resume.
//   * An integration step runs only when a connector registered that
//     capability. A write connector must sit immediately after the approval
//     that was just granted, so a plan cannot reach a side effect on its own
//     authority. An unregistered capability ends in `waiting`, never `done`.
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
function checkMemory(memory) {
  if (memory === null) return null;
  if (typeof memory !== 'object' || typeof memory.recall !== 'function' || typeof memory.recordEpisode !== 'function') deny('INVALID_MUSE_MEMORY');
  return memory;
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

export function createMuse({ store, gateway, executor, memory = null, clock = Date.now, maxSteps = MAX_PLAN_STEPS } = {}) {
  const history = checkStore(store);
  const plans = checkGateway(gateway);
  const effects = checkExecutor(executor);
  const personal = checkMemory(memory);
  if (typeof clock !== 'function') deny('INVALID_MUSE_CONFIG');
  if (!integer(maxSteps, 1, MAX_PLAN_STEPS)) deny('INVALID_MUSE_CONFIG');

  // The store may be local or hosted, and a hosted store answers over the
  // network, so every write is awaited. Awaiting a local store's answer is
  // free, and one orchestrator then serves both.
  async function append(scope, threadId, role, kind, body) {
    return history.appendTurn(scope, threadId, { role, kind, body });
  }

  // What the executor knows about a capability, if anything. A non-connector
  // executor has no `describeIntegration`, so every integration waits, exactly
  // as it did before connectors existed.
  function integrationInfo(capability) {
    if (typeof effects.describeIntegration !== 'function') return null;
    try {
      const info = effects.describeIntegration(capability);
      return info !== null && typeof info === 'object' ? info : null;
    } catch {
      return null;
    }
  }
  function integrationCatalog() {
    if (typeof effects.integrationCatalog !== 'function') return [];
    try {
      const list = effects.integrationCatalog();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }
  // A registered integration is an action, so a run that executes it must still
  // produce a response. A plan ending in a registered integration is refused
  // before anything runs; a plan ending in an *unregistered* integration is the
  // honest `waiting` state and is allowed.
  function planNeedsResponse(plan) {
    const last = plan.steps[plan.steps.length - 1];
    return last.kind === 'integration' && integrationInfo(last.capability) !== null;
  }

  // The scope of the goal, read from the thread's own objective.
  //
  // The objective is the person's words, taken from the thread and never from
  // the plan's rewritten objective, so the bar an action is measured against
  // is the bar the person set — not one the model moved.
  async function goalScope(scope, threadId) {
    const thread = await history.thread(scope, threadId);
    // The registered capabilities are part of the reading, so a connector the
    // operator registered is read from the goal's own words by the same rules
    // as the reviewed vocabulary — not held here as a list of examples.
    const capabilities = integrationCatalog()
      .map(entry => (typeof entry === 'string' ? entry : entry?.capability))
      .filter(name => typeof name === 'string');
    return deriveScope(thread?.objective ?? '', { capabilities });
  }

  // The effect an approval is asking about: the first integration step after
  // the approval. It is the action the person is being asked to authorise, so
  // it is the action that is checked against the goal.
  function effectStepAfter(plan, index) {
    for (let i = index + 1; i < plan.steps.length; i++) {
      if (plan.steps[i].kind === 'integration') return plan.steps[i];
    }
    return null;
  }

  // The receipts this run actually earned, read back from the thread.
  //
  // The thread is the record of truth, so the receipts are taken from the
  // hash-chained turns rather than from a live variable: a resumed mission
  // rebuilds the same evidence it had before. Each receipt carries the digest
  // of the plan that authorised it, so evidence left over from an earlier
  // plan is not evidence for this one.
  async function recordedReceipts(scope, threadId) {
    const receipts = [];
    for (const turn of await history.turns(scope, threadId)) {
      if (turn.kind !== 'tool' || !turn.body?.receipt) continue;
      receipts.push({
        stepId: turn.body.stepId,
        tool: turn.body.tool,
        status: turn.body.status,
        planDigest: typeof turn.body.planDigest === 'string' ? turn.body.planDigest : null,
        receipt: turn.body.receipt
      });
    }
    return receipts;
  }

  // The one authoritative outcome check.
  //
  // The objective is the user's own words, taken from the thread and never
  // from the plan's rewritten objective, and the contract is derived from it
  // again here, so the check cannot be fed a bar the model wrote.
  async function outcomeFor(scope, threadId, plan, digest, respondText) {
    const thread = await history.thread(scope, threadId);
    const objective = thread?.objective ?? plan.objective;
    return assessOutcome({
      objective,
      contract: deriveContract(objective),
      steps: plan.steps,
      receipts: await recordedReceipts(scope, threadId),
      respondText,
      capabilities: integrationCatalog(),
      planDigest: digest
    });
  }

  // A run that is waiting is neither a failure nor a success. The verdict says
  // what is missing and what the person can do about it.
  async function waitingOutcome(scope, threadId, plan, digest, { capability = null, question = null }) {
    const assessed = await outcomeFor(scope, threadId, plan, digest, null);
    return Object.freeze({
      ...assessed,
      verdict: 'waiting',
      reason: capability === null ? 'APPROVAL_REQUIRED' : 'INTEGRATION_REQUIRED',
      summary: capability === null
        ? `The agent is waiting for a decision before it continues: ${question ?? 'the next step needs your approval'}. ${assessed.summary}`
        : `The capability ${capability} is not registered, so nothing was done. ${assessed.summary}`,
      nextAction: capability === null
        ? 'Approve or refuse the step that is waiting.'
        : `Register a ${capability} connector, then run the goal again.`
    });
  }

  // A run that failed. The code is the reason; nothing is claimed to have
  // happened and no receipt is claimed to exist.
  function failedOutcome(code) {
    return Object.freeze({
      schema: 'eternyx-muse-outcome-v1',
      verdict: 'failed',
      reason: code,
      summary: `The run stopped: ${code}. Nothing was claimed as done.`,
      satisfied: Object.freeze([]),
      outstanding: Object.freeze([]),
      evidence: Object.freeze([]),
      rejected: Object.freeze([]),
      contradictions: Object.freeze([]),
      nextAction: 'Ask the agent to run the goal again.',
      claim: null
    });
  }

  // Idempotent intake: the same thread id in the same scope returns the same
  // thread, and the goal turn is written exactly once.
  async function start(scope, input) {
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!exact(input, ['threadId', 'title', 'objective'])) deny('INVALID_MUSE_INPUT');
    const existing = await history.thread(scope, input.threadId);
    if (existing) return Object.freeze({ thread: existing, turns: await history.turns(scope, input.threadId) });
    const created = await history.openThread(scope, input);
    await append(scope, created.threadId, 'user', 'goal', { title: created.title, objective: created.objective });
    return Object.freeze({ thread: await history.thread(scope, created.threadId), turns: await history.turns(scope, created.threadId) });
  }

  // Record what actually happened, from the thread, after a terminal state.
  // Memory is context for the next plan, never authority for this one, so a
  // memory write failure is a notice and not a change to the run's outcome.
  async function recordEpisodeSafe(scope, threadId, { status, outcome }) {    if (!personal) return false;
    try {
      const thread = await history.thread(scope, threadId);
      const turns = await history.turns(scope, threadId);
      const planTurn = [...turns].reverse().find(turn => turn.kind === 'plan');
      const tools = [...new Set(turns.filter(turn => turn.kind === 'tool' && typeof turn.body?.tool === 'string').map(turn => turn.body.tool))];
      await personal.recordEpisode(scope, {
        threadId,
        objective: planTurn?.body?.objective ?? thread?.objective ?? 'unknown',
        outcome: String(outcome).slice(0, 2000),
        status,
        tools,
        digest: planTurn?.body?.digest ?? ''
      });
      return true;
    } catch (e) {
      try {
        await append(scope, threadId, 'system', 'notice', { reason: 'MEMORY_WRITE_FAILED', code: String(e?.message ?? 'MEMORY_WRITE_FAILED') });
      } catch {
        // The run result is already decided; a failing memory write cannot
        // rewrite it and cannot be allowed to hide it.
      }
      return false;
    }
  }

  async function fail(scope, threadId, stepId, code) {
    const outcome = failedOutcome(code);
    // The failure carries its own outcome, so a thread that is reopened or
    // listed shows what happened instead of showing nothing at all.
    await append(scope, threadId, 'system', 'failure', { ...(stepId ? { stepId } : {}), code, outcome });
    await history.setStatus(scope, threadId, 'failed');
    const memoryRecorded = await recordEpisodeSafe(scope, threadId, { status: 'failed', outcome: code });
    return Object.freeze({
      status: 'failed',
      threadId,
      stepId: stepId ?? null,
      code,
      verdict: outcome.verdict,
      summary: outcome.summary,
      outcome,
      memoryRecorded,
      thread: await history.thread(scope, threadId)
    });
  }

  // Execute a validated plan from an index. `run` starts at 0; `resume` starts
  // after the approved step and carries the receipts already earned plus the id
  // of the approval that was just granted. A write connector is allowed only
  // when the step immediately before it is that granted approval.
  async function executeFrom(scope, threadId, plan, digest, startIndex, evidence, grantedApprovalStepId = null) {
    for (let i = startIndex; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      if (step.kind === 'approval') {
        const approvalId = approvalIdFor(digest, step.id);
        // The action the person is being asked to authorise is checked against
        // the goal *before* the question is asked. An action that names a
        // different amount, a different target, or an action the goal forbade
        // is refused here — before any handler is reached and before anybody
        // is asked to say yes to it.
        const action = effectStepAfter(plan, i);
        let actionInfo = null;
        if (action) {
          const check = checkActionScope(await goalScope(scope, threadId), {
            capability: action.capability,
            input: action.input
          });
          if (!check.ok) return fail(scope, threadId, step.id, check.code);
          const carried = actionScope(action.input);
          actionInfo = {
            capability: action.capability,
            stepId: action.id,
            destination: carried.destination,
            amount: carried.amount,
            version: carried.version
          };
        }
        const outcome = await waitingOutcome(scope, threadId, plan, digest, { question: step.question });
        // The notice carries the outcome as well as the question, so a thread
        // that is reopened, listed or exported still says what the run was
        // waiting for and why.
        await append(scope, threadId, 'system', 'notice', {
          reason: 'APPROVAL_REQUIRED',
          stepId: step.id,
          question: step.question,
          risk: step.risk,
          planDigest: digest,
          approvalId,
          action: actionInfo,
          outcome
        });
        await history.setStatus(scope, threadId, 'waiting');
        return Object.freeze({
          status: 'waiting',
          threadId,
          reason: 'APPROVAL_REQUIRED',
          approvalId,
          stepId: step.id,
          question: step.question,
          risk: step.risk,
          action: actionInfo,
          verdict: outcome.verdict,
          summary: outcome.summary,
          outcome,
          thread: await history.thread(scope, threadId)
        });
      }
      if (step.kind === 'respond') {
        // Reaching the reply is not success. The outcome is decided by the
        // check, and the reply is only the agent's claim.
        const outcome = await outcomeFor(scope, threadId, plan, digest, step.text);
        await append(scope, threadId, 'agent', 'outcome', { text: step.text, evidence, digest, outcome });
        await history.setStatus(scope, threadId, 'done');
        // What is remembered is the proved outcome, never the agent's words:
        // an episode only counts as done when the goal was fully achieved.
        const achieved = outcome.verdict === 'verified' || outcome.verdict === 'answered';
        const memoryRecorded = await recordEpisodeSafe(scope, threadId, {
          status: achieved ? 'done' : 'failed',
          outcome: `${outcome.verdict} — ${outcome.summary}`
        });
        return Object.freeze({
          status: 'done',
          threadId,
          text: step.text,
          verdict: outcome.verdict,
          summary: outcome.summary,
          evidence: Object.freeze(evidence),
          outcome,
          memoryRecorded,
          thread: await history.thread(scope, threadId)
        });
      }

      // A tool step and a registered integration step both become an effect.
      // An integration that no connector registered stops the run honestly.
      let expected;
      if (step.kind === 'integration') {
        const info = integrationInfo(step.capability);
        if (!info) {
          const outcome = await waitingOutcome(scope, threadId, plan, digest, { capability: step.capability });
          await append(scope, threadId, 'agent', 'notice', {
            stepId: step.id,
            reason: 'INTEGRATION_REQUIRED',
            capability: step.capability,
            input: step.input,
            outcome
          });
          await history.setStatus(scope, threadId, 'waiting');
          return Object.freeze({
            status: 'waiting',
            threadId,
            stepId: step.id,
            capability: step.capability,
            reason: 'INTEGRATION_REQUIRED',
            verdict: outcome.verdict,
            summary: outcome.summary,
            outcome,
            thread: await history.thread(scope, threadId)
          });
        }
        const previous = plan.steps[i - 1];
        const approved = Boolean(previous && previous.kind === 'approval' && previous.id === grantedApprovalStepId);
        if (info.sideEffect === 'write' && !approved) {
          return fail(scope, threadId, step.id, 'WRITE_REQUIRES_APPROVAL');
        }
        // The last gate before the handler runs.
        //
        // The action is re-checked against the goal here, immediately before
        // dispatch, and not only when the approval was asked for. The plan is
        // bound to the digest the approval was granted against, so the action
        // cannot have changed since; what this proves is that the action the
        // person said yes to is the action that would really run — the same
        // amount, the same target, and nothing the goal forbade. A mismatch
        // ends the run with the handler never called.
        const check = checkActionScope(await goalScope(scope, threadId), {
          capability: step.capability,
          input: step.input
        });
        if (!check.ok) return fail(scope, threadId, step.id, check.code);
        expected = step.capability;
      } else {
        // step.kind === 'tool' — validation has already excluded anything else.
        expected = step.tool;
      }

      let result;
      try {
        result = await effects.execute(scope, step);
      } catch (e) {
        return fail(scope, threadId, step.id, String(e?.message ?? 'EXECUTION_FAILED'));
      }
      if (!result || result.status !== 'verified' || !result.receipt) {
        return fail(scope, threadId, step.id, 'RECEIPT_UNVERIFIED');
      }
      if (result.receipt.taskId !== step.id || result.receipt.tool !== expected) {
        return fail(scope, threadId, step.id, 'RECEIPT_MISMATCH');
      }
      const provenance = typeof result.receipt.connector === 'string'
        ? { connector: result.receipt.connector, sideEffect: result.receipt.sideEffect }
        : {};
      evidence.push(Object.freeze({
        stepId: step.id,
        tool: expected,
        status: 'verified',
        outputHash: result.receipt.outputHash,
        ...provenance
      }));
      await append(scope, threadId, 'tool', 'tool', { stepId: step.id, tool: expected, status: 'verified', planDigest: digest, ...provenance, receipt: result.receipt });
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
    const thread = await history.thread(scope, threadId);
    if (!thread) deny('THREAD_NOT_FOUND');
    if (thread.status !== 'open') deny('THREAD_NOT_OPEN');

    await history.transition(scope, threadId, 'open', 'running');
    const expectation = expectationFor(thread.objective);
    // The contract is derived from the user's own words and written to the
    // thread before the plan exists, so the bar the run is judged against is
    // on record before the model has had a say.
    await append(scope, threadId, 'system', 'expectation', { ...expectation, contract: deriveContract(thread.objective) });

    // Memory is offered to the planner as context and nothing more. The plan
    // it returns is still validated, and the executor still decides what runs.
    let context = { objective: thread.objective, expectation, tools: effects.catalog(), integrations: integrationCatalog() };
    if (personal) {
      let recalled;
      try {
        recalled = await personal.recall(scope, { objective: thread.objective });
      } catch (e) {
        return fail(scope, threadId, null, 'MEMORY_RECALL_FAILED');
      }
      context = Object.freeze({ ...context, memory: recalled });
    }
    let plan;
    try {
      plan = await plans.propose(context);
    } catch (e) {
      return fail(scope, threadId, null, String(e?.message ?? 'PLAN_FAILED'));
    }
    try {
      plan = validatePlan(plan, { maxSteps });
    } catch (e) {
      return fail(scope, threadId, null, String(e?.message ?? 'INVALID_PLAN'));
    }

    const digest = planDigest(plan);
    await append(scope, threadId, 'agent', 'plan', { objective: plan.objective, steps: plan.steps, digest });
    if (planNeedsResponse(plan)) return fail(scope, threadId, null, 'INTEGRATION_NEEDS_RESPONSE');
    return executeFrom(scope, threadId, plan, digest, 0, []);
  }

  async function pendingApproval(scope, threadId) {
    const turns = await history.turns(scope, threadId);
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
    const thread = await history.thread(scope, threadId);
    if (!thread) deny('THREAD_NOT_FOUND');
    if (thread.status !== 'waiting') deny('THREAD_NOT_WAITING');
    const { turns, notice, planTurn } = await pendingApproval(scope, threadId);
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
    if (planNeedsResponse(plan)) return fail(scope, threadId, notice.body.stepId, 'INTEGRATION_NEEDS_RESPONSE');

    // One atomic claim: a second concurrent or replayed resume loses here.
    await history.transition(scope, threadId, 'waiting', 'running');
    await append(scope, threadId, 'system', 'notice', { reason: 'APPROVAL_GRANTED', stepId: notice.body.stepId, approvalId: notice.body.approvalId });

    const evidence = [];
    for (const turn of turns) {
      if (turn.kind === 'tool' && turn.body?.receipt) {
        evidence.push(Object.freeze({ stepId: turn.body.stepId, tool: turn.body.tool, status: turn.body.status, outputHash: turn.body.receipt.outputHash, ...(typeof turn.body.connector === 'string' ? { connector: turn.body.connector, sideEffect: turn.body.sideEffect } : {}) }));
      }
    }
    return executeFrom(scope, threadId, plan, digest, index + 1, evidence, notice.body.stepId);
  }

  // Refuse a pending step. The confirmation is exactly `DENY <approvalId>`.
  async function reject(scope, threadId, input) {
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    if (!exact(input, ['approvalId', 'confirmation'])) deny('INVALID_MUSE_INPUT');
    if (typeof input.approvalId !== 'string' || typeof input.confirmation !== 'string' || input.confirmation.length > 96) deny('INVALID_MUSE_INPUT');
    const thread = await history.thread(scope, threadId);
    if (!thread) deny('THREAD_NOT_FOUND');
    if (thread.status !== 'waiting') deny('THREAD_NOT_WAITING');
    const { notice } = await pendingApproval(scope, threadId);
    if (!notice) deny('APPROVAL_NOT_FOUND');
    if (input.approvalId !== notice.body.approvalId) deny('APPROVAL_MISMATCH');
    if (input.confirmation !== 'DENY ' + notice.body.approvalId) deny('INVALID_CONFIRMATION');

    await history.transition(scope, threadId, 'waiting', 'running');
    const outcome = failedOutcome('APPROVAL_DENIED');
    // The refusal carries its outcome, so the thread keeps saying what
    // happened when it is reopened, listed or exported.
    await append(scope, threadId, 'system', 'notice', { reason: 'APPROVAL_DENIED', stepId: notice.body.stepId, approvalId: notice.body.approvalId, outcome });
    await history.setStatus(scope, threadId, 'failed');
    const memoryRecorded = await recordEpisodeSafe(scope, threadId, { status: 'failed', outcome: 'APPROVAL_DENIED' });
    return Object.freeze({
      status: 'failed',
      threadId,
      code: 'APPROVAL_DENIED',
      stepId: notice.body.stepId,
      verdict: outcome.verdict,
      summary: outcome.summary,
      outcome,
      memoryRecorded,
      thread: await history.thread(scope, threadId)
    });
  }

  async function startAndRun(scope, input) {
    const started = await start(scope, input);
    return run(scope, started.thread.threadId);
  }

  async function status(scope, threadId) {
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    const thread = await history.thread(scope, threadId);
    if (!thread) return null;
    return Object.freeze({ thread, turns: await history.turns(scope, threadId) });
  }

  return Object.freeze({ start, run, startAndRun, resume, reject, status });
}
