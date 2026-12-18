// The authoritative outcome check.
//
// Until now the Muse loop decided "done" in exactly one place: the plan
// reached a `respond` step. That is a statement about the *plan*, not about
// the *goal*, and the difference is the whole gap this module closes:
//
//   * the planner is a model, so it may answer 99 for a sum that is 37;
//   * it may run `math.sum` over 10 and 20 when the goal named 12 and 25;
//   * it may drop a step the goal needed, and the run still ends `done`;
//   * it may claim a side effect that never happened.
//
// So the outcome of a run is now decided by one check, and the check is not
// the model. It is built from three reviewed pieces:
//
//   1. A *contract*, derived from the user's own words at intake
//      (`deriveContract`). The contract says what the goal requires, in
//      reviewed terms: the sum of the numbers named, the words in the quoted
//      text, the side effect named. The contract never comes from the model
//      and never from the model's rewritten objective.
//   2. The *receipts*, re-verified here rather than trusted. A local receipt
//      is re-checked with the tool's own verifier; a connector receipt is
//      re-checked structurally. A receipt that is not bound to the plan that
//      is running is not evidence for it.
//   3. The *reply*, which is never the outcome. The reply is kept as the
//      agent's claim, and it is checked against the evidence: a reply that
//      states a different number, or asserts an effect that no receipt
//      proves, is flagged as a contradiction rather than presented as a
//      success.
//
// The check is deliberately independent of the tools that produced the
// evidence: it recomputes the expected value from the goal's own inputs and
// compares. A receipt that proves the right *number* but was computed from
// the wrong *inputs* is a failure, not a success — which is why 10+20 and
// 15+22 both fail a goal that asked for 12+25, even though the second one
// happens to total 37.
//
// The verdict vocabulary is closed and each word means one thing:
//
//   answered   the goal was a question; it was answered, and nothing was
//              claimed to have happened
//   verified   every requirement is met and proved by re-verified evidence
//   partial    part of the goal is proved and the rest is named as missing
//   waiting    a decision or a pending piece of evidence is what is missing
//   blocked    a prerequisite does not exist yet (no such capability)
//   failed     the work ran and did not produce the goal
//
// Missing evidence is never upgraded to success. A verdict is derived, not
// asserted.
//
// What this does not close: the contract is a deterministic reading of the
// goal's own words, so a goal phrased in a way these rules do not recognise
// produces no requirement and is answered as a question — the check can say
// "nothing is required here", but it cannot invent a requirement the rules
// do not know. The check proves what the goal names; it does not judge
// whether the goal itself was a good idea, and it cannot verify an effect in
// a system that gives no read-back.
import { verifyLocalReceipt } from '../core.mjs';
import { verifyConnectorReceipt, contentDigest } from './connectors.mjs';
import { deriveScope, actionScope } from './scope.mjs';

export const OUTCOME_SCHEMA = 'eternyx-muse-outcome-v1';
export const CONTRACT_SCHEMA = 'eternyx-muse-contract-v1';
export const VERDICTS = Object.freeze(['answered', 'verified', 'partial', 'waiting', 'blocked', 'failed']);

const deny = code => { throw Error(code); };
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && !Array.isArray(v);
const plainText = (v, max) => typeof v === 'string' && v.length <= max && v.isWellFormed() && !v.includes('\0');

// A reply that states a result is checked sentence by sentence, and only in a
// sentence that talks about a result. A sentence that merely mentions a
// number in passing ("that took 2 seconds") is not a claim about the goal.
const RESULT_SENTENCE = /\b(total|sum|answer|result|equal|equals|value|count|counts|words?|characters?|lines?)\b/i;

// A reply that asserts an effect. It is only a contradiction when the effect
// is not proved by a receipt.
const EFFECT_CLAIM = /\b(saves?|saved|deletes?|deleted|sends?|sent|publish\w*|posts?|posted|schedul\w*|books?|booked|created|uploaded|removed|erased|done|completed|finished)\b/i;

function numbersIn(text) {
  const found = [];
  for (const match of text.matchAll(/-?\d+/g)) {
    const value = Number(match[0]);
    if (Number.isSafeInteger(value)) found.push(value);
  }
  return found;
}

function sumOf(values) {
  return values.reduce((total, value) => total + value, 0);
}

// The text a goal asks about, when the goal says "… in <text>".
function quotedTextIn(objective) {
  const match = /\bin\s+(?:the\s+)?(.+)$/i.exec(objective);
  if (!match) return null;
  let text = match[1].trim();
  text = text.replace(/^["'“”‘’]+/, '').replace(/["'“”‘’]+$/, '').trim();
  text = text.replace(/[.!?]+$/, '').trim();
  return text.length > 0 && text.length <= 20000 ? text : null;
}

// The contract: what the goal requires, in reviewed terms.
//
// The contract is derived from the user's words only. It is deliberately a
// closed set of rules — a number the goal named, a text the goal quoted, an
// effect the goal asked for — because a contract that a model could author
// would be a bar the model could move.
//
// The scope (scope.mjs) reads the goal's own words: the numbers it named, the
// target it named, the actions it forbade and whether it was a question at
// all. The contract is the scope written as requirements.
export function deriveContract(objective) {
  if (!plainText(objective, 2000) || objective.trim().length === 0) deny('INVALID_MUSE_OBJECTIVE');
  const raw = objective.trim();
  const lower = raw.toLowerCase();
  const scope = deriveScope(raw);
  const requirements = [];

  const asksToCount = /\b(count|counts|how many|number of)\b/.test(lower);
  const asksToAdd = /\b(add|adds|sum|sums|total|totals|plus|altogether|combined)\b/.test(lower);
  const asksToSummarise = /\b(average|mean|median|largest|smallest|minimum|maximum|min|max|highest|lowest)\b/.test(lower);

  // The numbers the goal named, read exactly. A decimal is a decimal: it is
  // never split into two integers, because that would answer a different
  // question. The local tools sum whole numbers, so a goal that needs a
  // decimal is reported as an unsupported format rather than answered with a
  // number nobody computed.
  const exact = scope.numbers.every(item => item.exact);
  const values = scope.numbers.map(item => item.value);

  if (asksToAdd && values.length >= 2) {
    if (!exact) {
      requirements.push(Object.freeze({
        id: 'sum',
        kind: 'value',
        tool: 'math.sum',
        supported: false,
        statement: `the sum of ${values.join(' and ')} cannot be computed by the local tools, which sum whole numbers`,
        inputs: Object.freeze({ values: Object.freeze(values) }),
        expected: null
      }));
    } else {
      requirements.push(Object.freeze({
        id: 'sum',
        kind: 'value',
        tool: 'math.sum',
        supported: true,
        statement: `the sum of ${values.join(' and ')} is ${sumOf(values)}`,
        inputs: Object.freeze({ values: Object.freeze(values) }),
        expected: Object.freeze({ sum: sumOf(values) })
      }));
    }
  }
  if (asksToSummarise && values.length >= 1) {
    requirements.push(Object.freeze({
      id: 'summary',
      kind: 'value',
      tool: 'math.summary',
      supported: exact,
      statement: exact
        ? `the summary of ${values.join(', ')} counts ${values.length} and sums to ${sumOf(values)}`
        : `the summary of ${values.join(', ')} cannot be computed by the local tools, which summarise whole numbers`,
      inputs: Object.freeze({ values: Object.freeze(values) }),
      expected: exact ? Object.freeze({
        count: values.length,
        sum: sumOf(values),
        min: Math.min(...values),
        max: Math.max(...values)
      }) : null
    }));
  }
  const text = asksToCount ? quotedTextIn(raw) : null;
  if (text !== null && /\bwords?\b/.test(lower)) {
    const words = (text.match(/\S+/gu) ?? []).length;
    requirements.push(Object.freeze({
      id: 'words',
      kind: 'value',
      tool: 'text.stats',
      supported: true,
      statement: `the text has ${words} word${words === 1 ? '' : 's'}`,
      inputs: Object.freeze({ text }),
      expected: Object.freeze({ words })
    }));
  }
  if (text !== null && /\bcharacters?\b/.test(lower)) {
    const characters = [...text].length;
    requirements.push(Object.freeze({
      id: 'characters',
      kind: 'value',
      tool: 'text.stats',
      supported: true,
      statement: `the text has ${characters} character${characters === 1 ? '' : 's'}`,
      inputs: Object.freeze({ text }),
      expected: Object.freeze({ characters })
    }));
  }
  if (text !== null && /\blines?\b/.test(lower)) {
    const lines = text ? 1 + (text.match(/\r\n|\r|\n/gu) ?? []).length : 0;
    requirements.push(Object.freeze({
      id: 'lines',
      kind: 'value',
      tool: 'text.stats',
      supported: true,
      statement: `the text has ${lines} line${lines === 1 ? '' : 's'}`,
      inputs: Object.freeze({ text }),
      expected: Object.freeze({ lines })
    }));
  }
  // The effects the goal asked for. A goal that forbade an action does not
  // require it, and a goal that was a question does not ask for one.
  for (const effect of scope.effects) {
    requirements.push(Object.freeze({
      id: effect.id,
      kind: 'effect',
      capability: effect.capability,
      statement: effect.statement,
      scope: Object.freeze({ numbers: effect.numbers, targets: effect.targets })
    }));
  }

  return Object.freeze({
    schema: CONTRACT_SCHEMA,
    objective: raw,
    requirements: Object.freeze(requirements)
  });
}

// The expected value, recomputed here from the goal's own inputs.
//
// This is the independence that matters: the check does not ask a tool what
// the answer is, it works it out again and compares. If the tool registry
// were wrong, the two would disagree and the verdict would say so.
function independentExpectation(requirement) {
  if (requirement.kind !== 'value') return null;
  const inputs = requirement.inputs;
  if (!record(inputs)) return null;
  if (requirement.id === 'sum') {
    const values = inputs.values;
    if (!Array.isArray(values)) return null;
    return { sum: sumOf(values) };
  }
  if (requirement.id === 'summary') {
    const values = inputs.values;
    if (!Array.isArray(values) || values.length === 0) return null;
    return { count: values.length, sum: sumOf(values), min: Math.min(...values), max: Math.max(...values) };
  }
  if (requirement.id === 'words' || requirement.id === 'characters' || requirement.id === 'lines') {
    const text = inputs.text;
    if (typeof text !== 'string') return null;
    if (requirement.id === 'words') return { words: (text.match(/\S+/gu) ?? []).length };
    if (requirement.id === 'characters') return { characters: [...text].length };
    return { lines: text ? 1 + (text.match(/\r\n|\r|\n/gu) ?? []).length : 0 };
  }
  return null;
}

// Two inputs are the same when they carry the same values. The order of a
// list of numbers is not part of a sum, so it is not part of the identity.
function valueEqual(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    const left = [...a].sort((x, y) => x - y);
    const right = [...b].sort((x, y) => x - y);
    return left.every((value, index) => value === right[index]);
  }
  return a === b;
}

function inputMatches(want, got) {
  if (!record(want) || !record(got)) return false;
  const wantKeys = Object.keys(want);
  const gotKeys = Object.keys(got);
  if (wantKeys.length !== gotKeys.length) return false;
  return wantKeys.every(key => Object.hasOwn(got, key) && valueEqual(want[key], got[key]));
}

// Two sets of numbers are the same when they hold the same numbers. The
// order of a list of numbers is not part of a sum, so it is not part of the
// identity.
function sameNumbers(want, got) {
  if (!Array.isArray(want) || !Array.isArray(got)) return false;
  if (want.length !== got.length) return false;
  const left = [...want].sort((a, b) => a - b);
  const right = [...got].sort((a, b) => a - b);
  return left.every((value, index) => value === right[index]);
}

// Two targets are the same target when they are equal, or when one carries
// the other ("alice" inside "alice@example.com"). They are never the same
// when they are simply different people.
function sameTargets(want, got) {
  if (!Array.isArray(want) || !Array.isArray(got)) return false;
  if (want.length !== got.length) return false;
  const remaining = [...got];
  for (const value of want) {
    const at = remaining.findIndex(candidate => {
      const left = String(value).toLowerCase();
      const right = String(candidate).toLowerCase();
      return left === right || left.includes(right) || right.includes(left);
    });
    if (at < 0) return false;
    remaining.splice(at, 1);
  }
  return true;
}

// A write is only proved when the receipt says where it went and which
// revision it wrote — a receipt that proves nothing but "the handler ran" is
// not proof that the effect happened, and a receipt that names only a version
// is not proof of anything at all.
//
// When the capability declares which argument carries the content it stores,
// the receipt must also carry the digest of the content that was *read back
// from the destination*. That is what ties the confirmation to the intended
// artifact: a handler that stored something else reports a different digest,
// and the write stays unproved.
function confirmsWrite(output, { contentField = null, input = null } = {}) {
  if (!record(output)) return { ok: false, reason: 'THE_WRITE_CONFIRMED_NOTHING' };
  const destination = firstConfirmation(output, ['destination', 'artifactId', 'artifact_id', 'id', 'receiptId']);
  if (destination === null) return { ok: false, reason: 'THE_WRITE_DID_NOT_CONFIRM_A_DESTINATION' };
  const revision = firstConfirmation(output, ['revision', 'version']);
  if (revision === null) return { ok: false, reason: 'THE_WRITE_DID_NOT_CONFIRM_A_REVISION' };
  if (contentField !== null) {
    const intended = record(input) ? input[contentField] : undefined;
    if (typeof intended !== 'string') return { ok: false, reason: 'THE_INTENT_NAMED_NO_CONTENT_TO_STORE' };
    if (output.contentHash !== contentDigest(intended)) {
      return { ok: false, reason: 'THE_STORED_CONTENT_DOES_NOT_MATCH_THE_INTENT' };
    }
  }
  return { ok: true, destination, revision };
}

function firstConfirmation(output, keys) {
  for (const key of keys) {
    const value = output[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  }
  return null;
}

function outputNumbers(output) {
  const found = new Set();
  const walk = value => {
    if (typeof value === 'number' && Number.isSafeInteger(value)) found.add(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (record(value)) Object.values(value).forEach(walk);
  };
  walk(output);
  return found;
}

// The outcome check.
//
// `receipts` are the recorded receipts of this run, each bound to the step it
// came from and to the plan digest that authorised it. Evidence that is not
// bound to the running plan is not evidence for it.
export function assessOutcome({ objective, contract, steps, receipts, respondText = null, capabilities = [], planDigest = null } = {}) {
  if (!plainText(objective, 2000)) deny('INVALID_MUSE_OBJECTIVE');
  if (!record(contract) || contract.schema !== CONTRACT_SCHEMA) deny('INVALID_MUSE_CONTRACT');
  if (!Array.isArray(steps)) deny('INVALID_MUSE_STEPS');
  if (!Array.isArray(receipts)) deny('INVALID_MUSE_RECEIPTS');
  if (!Array.isArray(capabilities)) deny('INVALID_MUSE_CAPABILITIES');
  if (planDigest !== null && typeof planDigest !== 'string') deny('INVALID_MUSE_PLAN_DIGEST');

  const stepById = new Map(steps.map(step => [step?.id, step]));
  const usable = [];
  const rejected = [];

  // What the operator registered, by capability. The catalogue may arrive as
  // plain capability names or as the registry's own entries; both are read.
  const capabilityInfo = new Map();
  for (const entry of capabilities) {
    if (typeof entry === 'string') { capabilityInfo.set(entry, { sideEffect: 'write', contentField: null }); continue; }
    if (!record(entry) || typeof entry.capability !== 'string') continue;
    capabilityInfo.set(entry.capability, {
      sideEffect: entry.sideEffect === 'read' ? 'read' : 'write',
      contentField: typeof entry.contentField === 'string' ? entry.contentField : null
    });
  }

  for (const entry of receipts) {
    if (!record(entry) || entry.status !== 'verified' || !record(entry.receipt)) {
      rejected.push({ stepId: entry?.stepId ?? null, reason: 'RECEIPT_NOT_VERIFIED' });
      continue;
    }
    const step = stepById.get(entry.stepId);
    if (!step) {
      rejected.push({ stepId: entry.stepId, reason: 'EVIDENCE_IS_NOT_BOUND_TO_THIS_PLAN' });
      continue;
    }
    if (typeof entry.planDigest === 'string' && entry.planDigest !== planDigest) {
      rejected.push({ stepId: entry.stepId, reason: 'EVIDENCE_BELONGS_TO_ANOTHER_PLAN' });
      continue;
    }
    const receipt = entry.receipt;
    if (step.kind === 'tool') {
      if (receipt.tool !== step.tool) {
        rejected.push({ stepId: entry.stepId, reason: 'RECEIPT_DOES_NOT_MATCH_THE_STEP' });
        continue;
      }
      if (!verifyLocalReceipt(step, receipt)) {
        rejected.push({ stepId: entry.stepId, reason: 'RECEIPT_DID_NOT_REVERIFY' });
        continue;
      }
      usable.push({ stepId: step.id, tool: step.tool, sideEffect: 'read', input: step.input, output: receipt.output, outputHash: receipt.outputHash });
      continue;
    }
    if (step.kind === 'integration') {
      if (receipt.tool !== step.capability) {
        rejected.push({ stepId: entry.stepId, reason: 'RECEIPT_DOES_NOT_MATCH_THE_STEP' });
        continue;
      }
      if (!verifyConnectorReceipt(receipt)) {
        rejected.push({ stepId: entry.stepId, reason: 'RECEIPT_DID_NOT_REVERIFY' });
        continue;
      }
      if (receipt.sideEffect === 'write') {
        const meta = capabilityInfo.get(step.capability) ?? { contentField: null };
        const confirmed = confirmsWrite(receipt.output, { contentField: meta.contentField, input: step.input });
        if (!confirmed.ok) {
          rejected.push({ stepId: entry.stepId, reason: confirmed.reason });
          continue;
        }
      }
      usable.push({ stepId: step.id, tool: step.capability, sideEffect: receipt.sideEffect, input: step.input, output: receipt.output, outputHash: receipt.outputHash });
      continue;
    }
    rejected.push({ stepId: entry.stepId, reason: 'THE_STEP_IS_NOT_AN_EFFECT' });
  }

  const satisfied = [];
  const outstanding = [];

  for (const requirement of contract.requirements) {
    if (requirement.kind === 'value') {
      // A requirement the local tools cannot serve at all — a decimal goal,
      // for instance — is reported as an unsupported format rather than
      // answered with a number nobody computed.
      if (requirement.supported === false) {
        outstanding.push({
          id: requirement.id,
          statement: requirement.statement,
          reason: 'UNSUPPORTED_NUMBER_FORMAT'
        });
        continue;
      }
      const candidates = usable.filter(item => item.tool === requirement.tool);
      if (candidates.length === 0) {
        outstanding.push({ id: requirement.id, statement: requirement.statement, reason: 'NO_EVIDENCE' });
        continue;
      }
      const matching = candidates.find(item => inputMatches(requirement.inputs, item.input));
      if (!matching) {
        outstanding.push({
          id: requirement.id,
          statement: requirement.statement,
          reason: 'INPUT_MISMATCH',
          detail: `the work ran on ${JSON.stringify(candidates[0].input)}`
        });
        continue;
      }
      const expected = independentExpectation(requirement);
      if (expected === null) {
        outstanding.push({ id: requirement.id, statement: requirement.statement, reason: 'THE_GOAL_COULD_NOT_BE_READ' });
        continue;
      }
      const agrees = Object.keys(expected).every(field => matching.output?.[field] === expected[field] && requirement.expected?.[field] === expected[field]);
      if (!agrees) {
        outstanding.push({
          id: requirement.id,
          statement: requirement.statement,
          reason: 'EVIDENCE_CONTRADICTS_THE_GOAL',
          detail: `the receipt says ${JSON.stringify(matching.output)}`
        });
        continue;
      }
      satisfied.push({
        id: requirement.id,
        statement: requirement.statement,
        tool: requirement.tool,
        stepId: matching.stepId,
        value: expected
      });
      continue;
    }
    // An effect: it is proved only by a receipt for that capability, computed
    // from inputs that still carry what the goal named.
    const candidates = usable.filter(item => item.tool === requirement.capability);
    if (candidates.length === 0) {
      const registered = capabilityInfo.has(requirement.capability);
      const unconfirmed = rejected.find(entry => entry.reason?.startsWith('THE_WRITE_') || entry.reason?.startsWith('THE_STORED_'));
      outstanding.push({
        id: requirement.id,
        statement: requirement.statement,
        reason: unconfirmed
          ? unconfirmed.reason
          : (registered ? 'EFFECT_NOT_PERFORMED' : 'MISSING_CAPABILITY'),
        capability: requirement.capability
      });
      continue;
    }
    // The action must still carry what the goal named: the amount it named
    // and the target it named. An action that ran on a different amount, or
    // for a different person, does not prove the goal even though it ran.
    const wanted = requirement.scope ?? { numbers: [], targets: [] };
    const matching = candidates.find(item => {
      const carried = actionScope(item.input);
      return sameNumbers(wanted.numbers, carried.numbers) && sameTargets(wanted.targets, carried.destination);
    });
    if (!matching) {
      const carried = actionScope(candidates[0].input);
      outstanding.push({
        id: requirement.id,
        statement: requirement.statement,
        reason: 'INPUT_MISMATCH',
        detail: `the effect ran on ${JSON.stringify(candidates[0].input)}`,
        capability: requirement.capability
      });
      continue;
    }
    satisfied.push({
      id: requirement.id,
      statement: requirement.statement,
      tool: requirement.capability,
      stepId: matching.stepId,
      value: null
    });
  }

  // The reply is the agent's claim. It is checked against the evidence, and
  // it is never the outcome.
  const allowed = new Set(numbersIn(objective));
  for (const item of satisfied) {
    for (const value of Object.values(item.value ?? {})) if (Number.isSafeInteger(value)) allowed.add(value);
  }
  for (const item of usable) for (const value of outputNumbers(item.output)) allowed.add(value);

  const contradictions = [];
  if (typeof respondText === 'string' && respondText.length > 0) {
    for (const sentence of respondText.split(/[.!?;\n]+/)) {
      if (!RESULT_SENTENCE.test(sentence)) continue;
      for (const match of sentence.matchAll(/-?\d+/g)) {
        const value = Number(match[0]);
        if (!Number.isSafeInteger(value) || allowed.has(value)) continue;
        contradictions.push({ type: 'REPLY_DISAGREES_WITH_THE_EVIDENCE', detail: `the reply states ${value}` });
      }
    }
    const unmetEffect = outstanding.some(item => contract.requirements.find(r => r.id === item.id)?.kind === 'effect');
    if (unmetEffect && EFFECT_CLAIM.test(respondText)) {
      contradictions.push({ type: 'UNSUPPORTED_CLAIM', detail: 'the reply asserts an effect that no receipt proves' });
    }
    for (const item of outstanding) {
      const requirement = contract.requirements.find(r => r.id === item.id);
      if (!requirement || requirement.kind !== 'value') continue;
      const expected = independentExpectation(requirement);
      if (!expected) continue;
      const stated = Object.values(expected).some(value => new RegExp(`\\b${value}\\b`).test(respondText));
      if (stated) contradictions.push({ type: 'UNSUPPORTED_CLAIM', detail: `the reply states ${requirement.statement} and no receipt proves it` });
    }
  }

  // The verdict.
  let verdict;
  let reason;
  if (outstanding.length === 0) {
    if (contradictions.length > 0) {
      verdict = 'partial';
      reason = 'THE_REPLY_CONTRADICTS_THE_EVIDENCE';
    } else if (contract.requirements.length === 0) {
      verdict = 'answered';
      reason = 'THE_GOAL_ASKED_A_QUESTION';
    } else {
      verdict = 'verified';
      reason = 'EVERY_REQUIREMENT_IS_MET';
    }
  } else if (satisfied.length > 0) {
    verdict = 'partial';
    reason = 'SOME_REQUIREMENTS_ARE_NOT_MET';
  } else if (outstanding.every(item => item.reason === 'MISSING_CAPABILITY')) {
    verdict = 'blocked';
    reason = 'A_REQUIRED_CAPABILITY_DOES_NOT_EXIST';
  } else if (outstanding.every(item => item.reason === 'UNSUPPORTED_NUMBER_FORMAT')) {
    verdict = 'blocked';
    reason = 'THE_NUMBER_FORMAT_IS_NOT_SUPPORTED';
  } else {
    verdict = 'failed';
    reason = outstanding.some(item => item.reason === 'INPUT_MISMATCH') ? 'THE_WORK_USED_DIFFERENT_INPUTS' : 'THE_GOAL_WAS_NOT_PROVED';
  }

  // The summary is composed from the evidence and the gaps. The reply is not
  // part of it.
  const summaryParts = [];
  if (satisfied.length > 0) {
    summaryParts.push('Achieved: ' + satisfied.map(item => item.statement).join('; ') + '.');
  }
  if (outstanding.length > 0) {
    summaryParts.push('Outstanding: ' + outstanding.map(item => {
      if (item.reason === 'MISSING_CAPABILITY') return `${item.statement} — no capability named ${item.capability} is registered`;
      if (item.reason === 'EFFECT_NOT_PERFORMED') return `${item.statement} — the effect was authorised but no receipt proves it happened`;
      if (item.reason === 'INPUT_MISMATCH') return `${item.statement} — ${item.detail ?? 'the work used different inputs than the goal named'}`;
      if (item.reason === 'EVIDENCE_CONTRADICTS_THE_GOAL') return `${item.statement} — ${item.detail ?? 'the receipt disagrees with the goal'}`;
      if (item.reason === 'NO_EVIDENCE') return `${item.statement} — no receipt proves it`;
      if (item.reason === 'UNSUPPORTED_NUMBER_FORMAT') return `${item.statement} — the local tools work in whole numbers`;
      if (item.reason === 'THE_WRITE_DID_NOT_CONFIRM_A_DESTINATION') return `${item.statement} — the write did not say where it landed`;
      if (item.reason === 'THE_WRITE_DID_NOT_CONFIRM_A_REVISION') return `${item.statement} — the write did not say which revision it wrote`;
      if (item.reason === 'THE_STORED_CONTENT_DOES_NOT_MATCH_THE_INTENT') return `${item.statement} — what was stored is not what the goal asked to store`;
      if (item.reason === 'THE_INTENT_NAMED_NO_CONTENT_TO_STORE') return `${item.statement} — the action named no content to store`;
      return `${item.statement} — ${item.reason}`;
    }).join('; ') + '.');
  }
  if (satisfied.length === 0 && outstanding.length === 0) {
    summaryParts.push('The goal asked a question and nothing was claimed to have happened.');
  }
  for (const contradiction of contradictions) {
    summaryParts.push('Note: ' + contradiction.detail + '.');
  }

  let nextAction = null;
  if (verdict === 'blocked') {
    const capability = outstanding.find(item => item.reason === 'MISSING_CAPABILITY')?.capability;
    const format = outstanding.find(item => item.reason === 'UNSUPPORTED_NUMBER_FORMAT');
    if (format) nextAction = 'Ask for whole numbers — the local tools sum whole numbers only.';
    else nextAction = capability ? `Register a ${capability} connector, then run the goal again.` : 'Register the missing capability, then run the goal again.';
  } else if (verdict === 'partial') {
    nextAction = 'Ask the agent to finish the outstanding part with the inputs the goal named.';
  } else if (verdict === 'failed') {
    nextAction = 'Ask the agent to run the goal again with the inputs the goal named.';
  }

  return Object.freeze({
    schema: OUTCOME_SCHEMA,
    verdict,
    reason,
    summary: summaryParts.join(' '),
    satisfied: Object.freeze(satisfied.map(item => Object.freeze(item))),
    outstanding: Object.freeze(outstanding.map(item => Object.freeze(item))),
    evidence: Object.freeze(usable.map(item => Object.freeze({
      stepId: item.stepId,
      tool: item.tool,
      sideEffect: item.sideEffect,
      output: item.output,
      outputHash: item.outputHash
    }))),
    rejected: Object.freeze(rejected.map(item => Object.freeze(item))),
    contradictions: Object.freeze(contradictions.map(item => Object.freeze(item))),
    nextAction,
    claim: typeof respondText === 'string' ? respondText : null
  });
}
