// The long-horizon runner.
//
// The runtime holds a run open across steps and across process deaths. This
// module is what actually drives it: it asks a planner for the next step,
// runs that step through the agent loop, commits the result as a checkpoint
// and asks the verifier whether the objective has been met.
//
// The split is deliberate. The runtime owns durability and bounds. The
// planner owns what to try next. The agent loop owns the propose-validate-
// authorize-execute-verify cycle for a single turn. The verifier owns the
// verdict. Nothing here can declare success on its own: the run is
// completed only when the verifier says the objective was met against the
// reviewed criteria.
//
// The planner is a function, not a model. It receives the current state and
// returns either a step plan or a stop. That keeps the runner testable
// offline and keeps the decision about *what to do* out of the component
// that decides *how long to keep going*.
const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v);

// Run an objective to completion.
//
// `runtime` is the durable runtime, `loopFactory` produces an agent loop
// for a step, `planner` proposes the next step and `verifier` produces the
// verdict. The runner stops on the first of: the objective being verified,
// the planner asking to stop, the step budget, the time budget, or an
// unrecoverable error in a step.
//
// A step that fails is recorded as a failed step and the run continues,
// because a long objective is expected to contain failed attempts. What is
// not allowed is for a failure to be reported as progress.
export async function runObjective({ runtime, runId, planner, loopFactory, verifier, onStep = null } = {}) {
  if (!runtime || typeof runtime.state !== 'function' || typeof runtime.commit !== 'function') deny('INVALID_RUNNER_RUNTIME');
  if (!label(runId)) deny('INVALID_RUNNER_RUN_ID');
  if (typeof planner !== 'function') deny('INVALID_RUNNER_PLANNER');
  if (typeof loopFactory !== 'function') deny('INVALID_RUNNER_LOOP');
  if (!verifier || typeof verifier.verify !== 'function') deny('INVALID_RUNNER_VERIFIER');
  if (onStep !== null && typeof onStep !== 'function') deny('INVALID_RUNNER_CALLBACK');

  const steps = [];
  const receipts = [];
  let stopped = null;

  for (;;) {
    const budget = runtime.canStep(runId);
    if (!budget.allowed) { stopped = budget.reason; break; }
    // The digest of the state this step is planned against. It is taken
    // before the planner runs, so a step is committed against the state it
    // was planned against and not against whatever the step changed.
    const plannedAgainst = runtime.stateHash(runId);
    const state = runtime.state(runId);
    const planned = await planner({ state: state, stepCount: state.run.stepCount });
    if (!planned || planned.kind === 'stop') { stopped = 'PLANNER_STOPPED'; break; }
    if (!exact(planned, ['kind', 'id', 'plan', 'objective'])) deny('INVALID_RUNNER_PLAN');
    if (!label(planned.id)) deny('INVALID_RUNNER_PLAN');
    if (planned.kind !== 'act') deny('INVALID_RUNNER_PLAN');

    const loop = loopFactory({ step: planned.id, state: state });
    if (!loop || typeof loop.run !== 'function') deny('INVALID_RUNNER_LOOP');
    const outcome = await loop.run(planned.objective);
    const stepReceipts = outcome.receipts ?? [];
    receipts.push(...stepReceipts);

    // The step is committed against the state it was planned against, so a
    // step that raced with another one is rejected rather than recorded.
    runtime.commit(runId, {
      id: planned.id,
      kind: 'act',
      plannedAgainst,
      plan: planned.plan,
      result: { status: outcome.status, receipts: stepReceipts, refusals: outcome.refusals ?? [], toolCalls: stepReceipts.length, objectiveVerified: outcome.objectiveVerified === true }
    });
    steps.push({ id: planned.id, status: outcome.status });
    if (onStep) onStep({ step: planned.id, status: outcome.status });

    const verdict = await verifier.verify({ objective: state.run.objective, criteria: state.run.criteria, receipts: receipts.slice(), final: outcome.final ?? null });
    if (verdict.objectiveVerified === true) {
      runtime.complete(runId, { objectiveVerified: true, verificationHash: verdict.verificationHash });
      return { state: 'completed', stopped: null, steps, verdict };
    }
  }

  const state = runtime.state(runId);
  const verdict = await verifier.verify({ objective: state.run.objective, criteria: state.run.criteria, receipts: receipts.slice(), final: null });
  runtime.abandon(runId, stopped ?? 'UNKNOWN');
  return { state: 'abandoned', stopped, steps, verdict };
}
