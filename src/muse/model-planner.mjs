import { toolCatalog } from '../core.mjs';

// A model-backed Muse planner.
//
// The gateway seam is provider-neutral, but a provider still has to be asked
// for a plan in the *Muse* plan shape: an ordered list of steps, each of which
// is a tool, a response or an approval. This adapter is that translation, and
// it is deliberately thin:
//
//   * The model is asked for one JSON object with the closed plan shape.
//   * The model is told the tools that actually exist and the schema of each
//     input, so it is not inventing capability names.
//   * The model's answer is untrusted: it is normalised here into the closed
//     step shapes, and the gateway re-validates the result against the closed
//     plan schema before a step can run.
//
// Normalisation is not authority. It removes what cannot be expressed in the
// closed schema (an unknown tool, an unknown step kind, a reply in the middle
// of a plan) and it renumbers step ids. It never adds a capability, never
// widens a tool's input and never turns an approval into something else.
//
// What this does not close: the prompt is written here, so a model that does
// not follow it produces a plan the gateway refuses (and the run fails with
// `INVALID_PLAN` rather than pretending). The prompt names the local tools
// only; a connector capability would have to be named here too, which is
// operator work. The planner drops a step that names a tool this agent does
// not have, so a plan that was mostly wrong arrives at the gateway shorter
// than the model wrote it — the dropped step is not reported as done.
import { validatePlan } from './plan.mjs';

const deny = code => { throw Error(code); };

const ALLOWED_KINDS = ['tool', 'respond', 'approval'];
const RISKS = ['low', 'medium', 'high'];
const MAX_STEPS = 6;
const MAX_OBJECTIVE = 2000;
const MAX_RAW_BYTES = 262144;
const LABEL = /^[A-Za-z0-9_-]{1,64}$/;

function catalogue() {
  return toolCatalog().map(tool => `${tool.name}(${JSON.stringify(tool.inputSchema)})`).join(', ');
}

const SYSTEM_PROMPT = [
  'You plan one goal into ordered steps and you answer only with JSON.',
  'Return exactly {"objective":"<the goal>","steps":[...]} and nothing else.',
  'Every step is an object with exactly the keys of its kind and nothing else:',
  '  {"id":"step-1","kind":"tool","title":"<short title>","tool":"<tool name>","input":{...}}',
  '  {"id":"step-2","kind":"respond","title":"<short title>","text":"<the final answer>"}',
  '  {"id":"step-3","kind":"approval","title":"<short title>","question":"<the question to ask>","risk":"low|medium|high"}',
  `The tools that exist are: ${catalogue()}.`,
  'Use only a tool from that list, and give it the exact input its schema asks for, with the real values from the goal.',
  'At most 6 steps. The last step is a respond. Never invent a tool, never claim execution, never include a step kind that is not listed.',
  'Use an approval step only when the goal needs a side effect the person must confirm, and put it immediately before the step it guards.',
  'If the goal cannot be done with the tools above, return a single respond step that says so plainly.',
  'Worked example. The goal "add 12 and 25" is answered with exactly:',
  '{"objective":"add 12 and 25","steps":[{"id":"step-1","kind":"tool","title":"Sum the numbers","tool":"math.sum","input":{"values":[12,25]}},{"id":"step-2","kind":"respond","title":"Answer","text":"The total is 37."}]}',
  'The goal "count the words in hello world" is answered with exactly:',
  '{"objective":"count the words in hello world","steps":[{"id":"step-1","kind":"tool","title":"Measure the text","tool":"text.stats","input":{"text":"hello world"}},{"id":"step-2","kind":"respond","title":"Answer","text":"The text has 2 words."}]}'
].join(' ');

const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && v.isWellFormed() && !v.includes('\0');
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && !Array.isArray(v);

// A model may wrap its JSON in a code fence or add a sentence around it. The
// fence is not authority, so it is stripped and the first JSON object in the
// text is taken. Anything that is not a JSON object is refused.
function extract(raw) {
  const text0 = raw.trim();
  const fenced = text0.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text0;
  const start = body.indexOf('{');
  if (start < 0) deny('INVALID_MODEL_JSON');
  let depth = 0, end = -1, inString = false, escaped = false;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) deny('INVALID_MODEL_JSON');
  try { return JSON.parse(body.slice(start, end + 1)); }
  catch { deny('INVALID_MODEL_JSON'); }
}

// One step, normalised into the closed shape for its kind. A step that cannot
// be expressed in that shape returns null and is dropped by the caller.
function normaliseStep(step, index, tools) {
  if (!record(step) || !ALLOWED_KINDS.includes(step.kind)) return null;
  const id = text(step.id, 64) && LABEL.test(step.id) ? step.id : `step-${index + 1}`;
  const title = text(step.title, 200) ? step.title : `Step ${index + 1}`;
  if (step.kind === 'tool') {
    if (!text(step.tool, 64) || !tools.has(step.tool)) return null;
    if (!record(step.input)) return null;
    return { id, kind: 'tool', title, tool: step.tool, input: structuredClone(step.input) };
  }
  if (step.kind === 'respond') {
    if (!text(step.text, 8000)) return null;
    return { id, kind: 'respond', title, text: step.text };
  }
  if (!text(step.question, 500)) return null;
  return { id, kind: 'approval', title, question: step.question, risk: RISKS.includes(step.risk) ? step.risk : 'medium' };
}

export function createMusePlanner({ adapter, name = 'muse-model-planner' } = {}) {
  if (adapter === null || typeof adapter !== 'object' || typeof adapter.generate !== 'function') deny('INVALID_MUSE_PLANNER');
  if (typeof name !== 'string' || !LABEL.test(name)) deny('INVALID_MUSE_PLANNER');
  const tools = new Set(toolCatalog().map(tool => tool.name));
  return Object.freeze({
    name,
    async propose(request) {
      const objective = request && typeof request.objective === 'string' ? request.objective : '';
      if (objective.trim().length === 0 || objective.length > MAX_OBJECTIVE) deny('INVALID_MUSE_OBJECTIVE');
      const raw = await adapter.generate({ system: SYSTEM_PROMPT, objective });
      if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_RAW_BYTES) deny('INVALID_MODEL_OUTPUT');
      const value = extract(raw);
      if (!record(value) || !Array.isArray(value.steps)) deny('INVALID_MODEL_OUTPUT');
      if (value.steps.length < 1 || value.steps.length > 32) deny('INVALID_MODEL_OUTPUT');

      // Normalise first, then trim: the model's order is kept, and a step that
      // cannot be expressed in the closed shape is dropped rather than
      // repaired into something the model did not ask for.
      const normalised = [];
      value.steps.forEach((step, index) => {
        const one = normaliseStep(step, index, tools);
        if (one === null) return;
        normalised.push(one);
      });

      // A reply is the answer, so it can only be the last step: one in the
      // middle is unreachable and the closed schema refuses it. The model's
      // *last* reply is kept as the answer and moved to the end, because
      // dropping it would replace the model's own words with a generic line
      // and lose the answer the person asked for.
      const replies = normalised.filter(step => step.kind === 'respond');
      const reply = replies.length > 0 ? replies[replies.length - 1] : null;
      // One slot is kept for the reply, so a plan is never longer than the
      // schema allows.
      const steps = normalised.filter(step => step.kind !== 'respond').slice(0, MAX_STEPS - 1);

      // A plan that ends in something other than a reply cannot end a run, so
      // a reply is appended. It states what the run is, not what succeeded.
      if (reply !== null) {
        steps.push(reply);
      } else if (steps.length === 0) {
        steps.push({
          id: 'step-1',
          kind: 'respond',
          title: 'Outcome',
          text: 'No supported plan: the goal could not be mapped onto the tools this agent has.'
        });
      } else {
        steps.push({
          id: `step-${steps.length + 1}`,
          kind: 'respond',
          title: 'Outcome',
          text: 'The steps above ran. Each verified output is shown with this run as the evidence of the result.'
        });
      }
      if (steps.length > MAX_STEPS) steps.length = MAX_STEPS;

      // Ids must be unique and label-shaped. They are renumbered here so a
      // model that repeats an id cannot make the plan ambiguous.
      const seen = new Set();
      for (const step of steps) {
        if (seen.has(step.id)) {
          let counter = seen.size;
          do { counter += 1; step.id = `step-${counter}`; } while (seen.has(step.id));
        }
        seen.add(step.id);
      }

      const plan = {
        objective: text(value.objective, MAX_OBJECTIVE) ? value.objective : objective,
        steps
      };
      // The plan is checked against the closed schema here as well as in the
      // gateway, so a malformed plan is refused at the seam that made it.
      return validatePlan(plan, { maxSteps: MAX_STEPS });
    }
  });
}
