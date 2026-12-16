import { createHash } from 'node:crypto';

// The plan is the only artifact a model may author, and it is data.
//
// A Muse-class agent turns a stated goal into an ordered set of steps and then
// runs them. The danger is that the planner is a model, so the plan must be
// treated exactly like any other untrusted model output: it is validated
// against a closed schema *before* the first step is attempted, it can name
// only a capability the executor already registered, and it cannot carry an
// authority, a limit or a credential of its own.
//
// Three step kinds exist today:
//
//   tool         run one operator-registered deterministic tool
//   respond      produce the final answer from the evidence already gathered
//   integration  a capability that is not registered yet (calendar, mail, ...)
//
// An integration step is deliberately *not* executed. It ends the run in a
// visible `waiting` state so a missing integration is never mistaken for a
// completed task. This is the seam that later slices fill with real connector
// manifests; until then the platform refuses rather than pretends.

const deny = code => { throw Error(code); };
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && v.isWellFormed() && !v.includes('\0');
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const capability = v => typeof v === 'string' && /^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+){1,4}$/.test(v);

export const STEP_KINDS = Object.freeze(['tool', 'respond', 'integration', 'approval']);
// `respond` always ends a run cleanly. `integration` may end a run only when the
// capability is not registered, which the orchestrator renders as `waiting`.
export const TERMINAL_KINDS = Object.freeze(['respond', 'integration']);
export const APPROVAL_RISKS = Object.freeze(['low', 'medium', 'high']);
export const MAX_PLAN_STEPS = 12;

function jsonBytes(v) {
  let encoded;
  try { encoded = JSON.stringify(v); } catch { deny('INVALID_STEP_INPUT'); }
  if (typeof encoded !== 'string') deny('INVALID_STEP_INPUT');
  if (Buffer.byteLength(encoded, 'utf8') > 65536) deny('INVALID_STEP_INPUT');
  return encoded;
}

function checkStep(step, index, seen) {
  if (!record(step) || !label(step.id) || seen.has(step.id)) deny('INVALID_PLAN_STEP');
  if (step.kind === 'tool') {
    if (!exact(step, ['id', 'kind', 'title', 'tool', 'input'])) deny('INVALID_PLAN_STEP');
    if (!text(step.title, 200) || !capability(step.tool) || !record(step.input)) deny('INVALID_PLAN_STEP');
    jsonBytes(step.input);
  } else if (step.kind === 'respond') {
    if (!exact(step, ['id', 'kind', 'title', 'text'])) deny('INVALID_PLAN_STEP');
    if (!text(step.title, 200) || !text(step.text, 8000)) deny('INVALID_PLAN_STEP');
  } else if (step.kind === 'integration') {
    if (!exact(step, ['id', 'kind', 'title', 'capability', 'input'])) deny('INVALID_PLAN_STEP');
    if (!text(step.title, 200) || !capability(step.capability) || !record(step.input)) deny('INVALID_PLAN_STEP');
    jsonBytes(step.input);
  } else if (step.kind === 'approval') {
    if (!exact(step, ['id', 'kind', 'title', 'question', 'risk'])) deny('INVALID_PLAN_STEP');
    if (!text(step.title, 200) || !text(step.question, 500) || !APPROVAL_RISKS.includes(step.risk)) deny('INVALID_PLAN_STEP');
  } else {
    deny('INVALID_PLAN_STEP');
  }
  seen.add(step.id);
  return index;
}

// A validated plan is returned as a fresh deep copy so the caller's object can
// never be mutated after validation to change what will run.
export function validatePlan(plan, { maxSteps = MAX_PLAN_STEPS } = {}) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_PLAN_STEPS) deny('INVALID_PLAN_LIMIT');
  if (!exact(plan, ['objective', 'steps']) || !text(plan.objective, 2000)) deny('INVALID_PLAN');
  if (!Array.isArray(plan.steps) || plan.steps.length < 1 || plan.steps.length > maxSteps) deny('INVALID_PLAN');
  const seen = new Set();
  plan.steps.forEach((step, i) => checkStep(step, i, seen));
  const last = plan.steps[plan.steps.length - 1];
  if (!TERMINAL_KINDS.includes(last.kind)) deny('INVALID_PLAN_TERMINAL');
  // A `respond` is a final answer, so one before the last step is unreachable.
  // An `integration` may sit mid-plan as an action step; only its *last-step*
  // role is terminal (a registered capability executes, an unregistered one
  // ends the run in `waiting`). The orchestrator decides which by asking the
  // executor; validation cannot know what the operator registered.
  for (const step of plan.steps.slice(0, -1)) {
    if (step.kind === 'respond') deny('UNREACHABLE_PLAN_STEP');
  }
  return structuredClone(plan);
}

// Deterministic serialization for the digest: key order in the caller's object
// must never change the hash of a plan that is otherwise identical.
function canonical(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return v;
  if (Array.isArray(v)) return v.map(canonical);
  const out = {};
  for (const key of Object.keys(v).sort()) out[key] = canonical(v[key]);
  return out;
}

// A stable digest over the exact plan that was validated, recorded with the
// thread so an operator can prove which plan a run was authorized against.
export function planDigest(plan) {
  const validated = validatePlan(plan);
  return createHash('sha256').update(JSON.stringify(canonical(validated))).digest('hex');
}
