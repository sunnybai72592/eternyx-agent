import { randomBytes } from 'node:crypto';
import { openThreadStore } from './muse/thread-store.mjs';
import { openMuseMemory } from './muse/memory.mjs';
import { createMuse } from './muse/orchestrator.mjs';
import { createModelGateway } from './muse/model-gateway.mjs';
import { createMusePlanner } from './muse/model-planner.mjs';
import { createLocalToolExecutor } from './muse/executor.mjs';

// The Muse loop inside the live preview.
//
// The preview is the real product path, so the agent has to be reachable from
// it rather than only from a library and a CLI. This module is the seam: it
// opens the durable Muse stores for the preview, turns the preview's local
// model into a plan author, and exposes four operations — start a goal, approve
// a paused step, refuse a paused step, and read a thread.
//
// Nothing here decides what runs. The plan comes from the model, the gateway
// re-validates it, and the orchestrator only accepts a receipt that verifies.
// The preview can ask for an approval, but it cannot supply one: the typed
// confirmation is checked against the plan digest, exactly as in the console.
//
// What this does not close: the preview agent runs the five deterministic local
// tools only — there is no connector registered here, so an integration step
// ends in `waiting` and says so. The plan author is the preview's local model;
// with no model present the agent is disabled rather than answering from
// anything else. The thread store is one local SQLite file with no recovery,
// and the memories it keeps are scoped to the preview account.

const deny = code => { throw Error(code); };

const MAX_GATEWAY_CALLS = 4;
const MAX_TITLE = 120;

const text = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 2000 && v.isWellFormed() && !v.includes('\0');
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);

export function openPreviewMuse({ threadsPath = null, memoryPath = null, plannerAdapter = null, clock = Date.now } = {}) {
  if (threadsPath !== null && (typeof threadsPath !== 'string' || !threadsPath.trim())) deny('INVALID_MUSE_THREADS_PATH');
  if (memoryPath !== null && (typeof memoryPath !== 'string' || !memoryPath.trim())) deny('INVALID_MUSE_MEMORY_PATH');
  if (plannerAdapter !== null && (typeof plannerAdapter !== 'object' || typeof plannerAdapter.generate !== 'function')) deny('INVALID_MUSE_PLANNER');
  if (typeof clock !== 'function') deny('INVALID_MUSE_CONFIG');

  // The agent is off until a place to keep its threads is named. An operator
  // who did not ask for it does not get one silently.
  const enabled = threadsPath !== null;
  const threads = enabled ? openThreadStore(threadsPath, { clock }) : null;
  const memory = memoryPath !== null ? openMuseMemory(memoryPath, { clock }) : null;
  const planner = plannerAdapter !== null ? createMusePlanner({ adapter: plannerAdapter }) : null;

  function muse() {
    if (!planner) deny('MUSE_PLANNER_DISABLED');
    // A fresh gateway per run: the call budget belongs to one goal, so a
    // long-lived session cannot spend another goal's budget.
    const gateway = createModelGateway({ adapter: planner, maxCalls: MAX_GATEWAY_CALLS });
    return createMuse({
      store: threads,
      gateway,
      executor: createLocalToolExecutor(),
      memory,
      clock
    });
  }

  function scopeOK(scope) {
    if (scope === null || typeof scope !== 'object') return false;
    return typeof scope.actor === 'string' && typeof scope.tenant === 'string';
  }

  // The turns of a thread are the record: the plan, the receipts, the
  // approval notice. The UI renders this and nothing else.
  //
  // The outcome of the run is read from the thread, so a thread that is
  // reopened or listed shows the verdict that was recorded when it ran, not a
  // fresh opinion about it. A run that is waiting, that failed or that was
  // refused records its outcome on the turn that says so, and the last
  // recorded outcome is the one the thread is left with.
  function recordedOutcome(turns) {
    let found = null;
    for (const turn of turns) {
      const outcome = turn.body?.outcome;
      if (outcome && typeof outcome === 'object' && typeof outcome.verdict === 'string') found = outcome;
    }
    return found;
  }

  // An approval is only offered while it can still be used: a thread that is
  // waiting, with an approval nobody has granted or refused yet. A refused or
  // consumed approval is inactive — the controls are not restored for it.
  function pendingApproval(turns, status) {
    const notices = turns.filter(turn => turn.kind === 'notice');
    const asked = [...notices].reverse().find(turn => turn.body?.reason === 'APPROVAL_REQUIRED');
    if (!asked) return null;
    const settled = notices.some(turn =>
      (turn.body?.reason === 'APPROVAL_GRANTED' || turn.body?.reason === 'APPROVAL_DENIED') &&
      turn.body?.approvalId === asked.body?.approvalId);
    if (settled || status !== 'waiting') return null;
    return asked;
  }

  function describe(scope, threadId) {
    const found = threads.thread(scope, threadId);
    if (!found) return null;
    const turns = threads.turns(scope, threadId);
    const plan = [...turns].reverse().find(turn => turn.kind === 'plan');
    const asked = [...turns].reverse().find(turn => turn.kind === 'notice' && turn.body?.reason === 'APPROVAL_REQUIRED');
    const live = pendingApproval(turns, found.status);
    const outcome = [...turns].reverse().find(turn => turn.kind === 'outcome');
    const receipts = turns.filter(turn => turn.kind === 'tool').map(turn => turn.body);
    const recorded = recordedOutcome(turns);
    return {
      threadId,
      status: found.status,
      objective: found.objective,
      updatedAt: found.updatedAt,
      plan: plan ? { objective: plan.body.objective, steps: plan.body.steps, digest: plan.body.digest } : null,
      // The approval, and whether it is still open. A refused or consumed
      // approval is reported as inactive rather than offered again.
      approval: asked
        ? {
            approvalId: asked.body.approvalId,
            stepId: asked.body.stepId,
            question: asked.body.question,
            risk: asked.body.risk,
            action: asked.body.action ?? null,
            pending: live !== null
          }
        : null,
      // The agent's own words, kept as the claim and never as the outcome.
      outcome: outcome ? outcome.body.text : null,
      // The verdict: what was achieved, what remains, and what can be done
      // next. A thread recorded before the outcome check existed has no
      // verdict, and a missing verdict is not a success.
      verdict: recorded ? recorded.verdict : null,
      summary: recorded ? recorded.summary : null,
      reason: recorded ? recorded.reason : null,
      satisfied: recorded ? recorded.satisfied : [],
      outstanding: recorded ? recorded.outstanding : [],
      contradictions: recorded ? recorded.contradictions : [],
      nextAction: recorded ? recorded.nextAction : null,
      // The evidence carries the verified output of each step, not only its
      // hash: the person asked a question, and the number that answers it is
      // the point. The hash is there too, so the output can be re-checked.
      evidence: receipts.map(receipt => ({
        stepId: receipt.stepId,
        tool: receipt.tool,
        status: receipt.status,
        output: receipt.receipt?.output ?? null,
        outputHash: receipt.receipt?.outputHash ?? null
      }))
    };
  }

  function result(scope, run) {
    const described = describe(scope, run.threadId);
    return Object.freeze({
      state: run.status,
      threadId: run.threadId,
      text: run.text ?? null,
      code: run.code ?? null,
      approvalId: run.approvalId ?? null,
      question: run.question ?? null,
      risk: run.risk ?? null,
      memoryRecorded: run.memoryRecorded ?? false,
      // The lifecycle status and the verdict are two different things. The
      // status says where the loop stopped; the verdict says what was really
      // achieved. A client must read the verdict.
      verdict: run.verdict ?? described?.verdict ?? null,
      summary: run.summary ?? described?.summary ?? null,
      outcome: run.outcome ?? null,
      thread: described
    });
  }

  async function goal(scope, objective) {
    if (!enabled) deny('MUSE_DISABLED');
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!text(objective)) deny('INVALID_MUSE_OBJECTIVE');
    const threadId = `muse-${randomBytes(8).toString('hex')}`;
    const title = objective.trim().slice(0, MAX_TITLE);
    const started = muse().startAndRun(scope, { threadId, title, objective: objective.trim() });
    return result(scope, await started);
  }

  async function approve(scope, threadId, input) {
    if (!enabled) deny('MUSE_DISABLED');
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    if (input === null || typeof input !== 'object') deny('INVALID_MUSE_INPUT');
    return result(scope, await muse().resume(scope, threadId, {
      approvalId: input.approvalId,
      confirmation: input.confirmation
    }));
  }

  async function refuse(scope, threadId, input) {
    if (!enabled) deny('MUSE_DISABLED');
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    if (input === null || typeof input !== 'object') deny('INVALID_MUSE_INPUT');
    return result(scope, await muse().reject(scope, threadId, {
      approvalId: input.approvalId,
      confirmation: input.confirmation
    }));
  }

  function list(scope) {
    if (!enabled) deny('MUSE_DISABLED');
    if (!scopeOK(scope)) deny('INVALID_MUSE_SCOPE');
    return threads.threads(scope).map(thread => {
      const described = describe(scope, thread.threadId);
      return {
        threadId: thread.threadId,
        status: thread.status,
        objective: thread.objective,
        updatedAt: thread.updatedAt,
        // The verdict the run recorded, so a list never shows a thread that
        // failed as if it had succeeded.
        verdict: described?.verdict ?? null,
        summary: described?.summary ?? null
      };
    });
  }

  return Object.freeze({
    enabled,
    plannerEnabled: planner !== null,
    goal,
    approve,
    refuse,
    list,
    thread: (scope, threadId) => describe(scope, threadId),
    close: () => {
      threads?.close();
      memory?.close();
    }
  });
}
