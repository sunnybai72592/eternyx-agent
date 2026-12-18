// The scope of a goal: what the person actually asked to happen.
//
// The outcome check (outcome.mjs) decides whether a run achieved the goal. It
// can only do that if it knows what the goal required — and the only honest
// source for that is the person's own words. This module reads them.
//
// It answers four reviewed questions:
//
//   1. *Which numbers did the goal name?* "Send 500 dollars to alice" names
//      500. The number is parsed exactly, so "12.5" is 12.5 and never 12 and
//      5 — a decimal goal is either answered honestly or reported as an
//      unsupported format, never silently turned into a different sum.
//   2. *Which target did the goal name?* The word after a target preposition
//      ("to alice", "from bob") is the destination. It is compared with what
//      the action would really carry, so an action aimed at somebody the goal
//      never named is refused *before* it runs.
//   3. *Which actions did the goal forbid?* "Save a draft but do not send it"
//      forbids sending. A forbidden action is not a requirement, and an action
//      the goal forbade is refused before it runs.
//   4. *Was the goal a question at all?* "What is a draft?" asks about a
//      draft; it does not ask for one to be saved.
//
// Everything here is a closed, reviewed rule set. It never comes from the
// model and never from the model's rewritten objective, so a plan cannot move
// the bar it is judged against.
//
// What this does not close: the rules recognise a small, deliberate English
// shape — a number, a target after a preposition, a negation before a verb.
// A goal phrased outside that shape yields no scope, and a goal with no scope
// is checked only for the effects it names. The scope is a boundary against
// the obvious substitutions (a different amount, a different person, an action
// the goal forbade); it is not a parser of natural language, and it does not
// understand a destination the goal described in its own words.

const deny = code => { throw Error(code); };
const plainText = (v, max) => typeof v === 'string' && v.length <= max && v.isWellFormed() && !v.includes('\0');

export const SCOPE_SCHEMA = 'eternyx-muse-scope-v1';

// The effect vocabulary.
//
// Each rule names a capability and the verbs that ask for it. A rule fires on
// the *action* the goal asks for — the verb — and not on the noun alone, so
// "What is a draft?" asks about a draft and does not ask for one to be saved.
export const EFFECT_RULES = Object.freeze([
  Object.freeze({ id: 'draft-save', capability: 'draft.save', verb: /\b(?:saves?|saved|saving)\b/i, statement: 'the draft is saved' }),
  Object.freeze({ id: 'record-delete', capability: 'record.delete', verb: /\b(?:deletes?|deleted|deleting)\b/i, statement: 'the record is deleted' }),
  Object.freeze({ id: 'mail-send', capability: 'mail.send', verb: /\b(?:sends?|sent|sending|e-?mails?)\b/i, statement: 'the message is sent' }),
  Object.freeze({ id: 'calendar-create', capability: 'calendar.create', verb: /\b(?:books?|booked|booking|schedul\w+)\b/i, statement: 'the appointment is booked' }),
  Object.freeze({ id: 'docs-publish', capability: 'docs.publish', verb: /\b(?:publish\w*|posts?|posted)\b/i, statement: 'the document is published' })
]);

// The numbers a goal names. A sign is part of the number; a thousands
// separator is not; a decimal is read as a decimal.
const NUMBER_SOURCE = /(?<![\w.\-])(-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?)(?!\w)/g;

// A number is exact when it has no fractional part. The local tools sum
// integers, so a decimal goal has no honest answer from them.
function readNumbers(text) {
  const found = [];
  for (const match of text.matchAll(NUMBER_SOURCE)) {
    const raw = match[0];
    const value = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(value)) continue;
    found.push(Object.freeze({ text: raw, value, exact: Number.isSafeInteger(value) }));
  }
  return found;
}

// The target prepositions. "to" and "from" name who; "for" names what for;
// "into" and "onto" name where it lands.
const TARGET_PREPOSITION = /\b(?:to|from|into|onto|towards?|for)\b[:\s]+/gi;

// Words that follow a preposition without naming a target.
const NOT_A_TARGET = new Set([
  'me', 'us', 'it', 'them', 'him', 'her', 'this', 'that', 'these', 'those',
  'today', 'tomorrow', 'yesterday', 'now', 'then', 'later', 'everything',
  'all', 'someone', 'anyone', 'everyone', 'nobody', 'please', 'there', 'here',
  'the', 'a', 'an', 'my', 'our', 'your', 'their', 'his', 'its',
  'usd', 'eur', 'gbp', 'dollars', 'euros', 'pounds', 'dollar', 'euro', 'pound',
  'draft', 'record', 'report', 'message', 'mail', 'email', 'meeting',
  'appointment', 'document', 'file', 'note', 'text', 'summary', 'preview',
  'test', 'demo', 'default', 'none', 'null', 'true', 'false'
]);

// A target is one token: a name, an address, a handle. A phrase ("the report")
// is content, not a destination, and is not compared.
const TARGET_TOKEN = /^[A-Za-z][A-Za-z0-9._@-]{0,63}$/;

// The negations that forbid what follows.
const NEGATION = /\b(?:do not|don'?t|does not|doesn'?t|never|without|no need to|avoid|refrain from|must not|mustn'?t|should not|shouldn'?t|cannot|can'?t)\b/gi;

// The words that make a goal a question rather than a request.
const INTERROGATIVE = /^(?:what|who|whom|whose|when|where|why|how|which|is|are|was|were|do|does|did|can|could|will|would|should|am|may|might)\b/i;

// The argument names that carry an amount, a revision and a destination. The
// plan may use its own names, so a name that is not recognised is treated as
// free text and ignored rather than guessed at.
const AMOUNT_KEY = /amount|total|value|sum|quantity|price|cost|balance|usd|eur|gbp/i;
const VERSION_KEY = /version|revision|^rev$/i;
const DESTINATION_KEY = /^to$|^from$|recipient|destination|target|account|owner|email|address|contact|payee|beneficiary/i;

function readTargets(text) {
  const found = [];
  for (const match of text.matchAll(TARGET_PREPOSITION)) {
    const tail = text.slice(match.index + match[0].length);
    const token = /^([^\s,.;:!?()]+)/.exec(tail);
    if (!token) continue;
    const value = token[1];
    if (!TARGET_TOKEN.test(value)) continue;
    if (NOT_A_TARGET.has(value.toLowerCase())) continue;
    found.push(value);
  }
  for (const match of text.matchAll(/:\s*([^\s,.;:!?()]+)/g)) {
    const value = match[1];
    if (!TARGET_TOKEN.test(value)) continue;
    if (NOT_A_TARGET.has(value.toLowerCase())) continue;
    found.push(value);
  }
  return [...new Set(found)];
}

// The clause of the goal that an effect verb governs: the text from the verb
// to the next effect verb. The numbers and targets in that clause are the
// ones the effect is about.
function clauseFrom(text, from) {
  let end = text.length;
  for (const rule of EFFECT_RULES) {
    const scanner = new RegExp(rule.verb.source, 'gi');
    for (const match of text.slice(from).matchAll(scanner)) {
      const at = from + match.index;
      if (at > from) { end = Math.min(end, at); break; }
    }
  }
  return text.slice(from, end);
}

// The forbidden actions. A negation is followed by the verb it forbids, and
// only within the same sentence.
function readProhibitions(text) {
  const forbidden = [];
  for (const match of text.matchAll(NEGATION)) {
    const tail = text.slice(match.index + match[0].length);
    const sentence = tail.split(/[.!?;\n]/)[0];
    for (const rule of EFFECT_RULES) {
      if (rule.verb.test(sentence) && !forbidden.includes(rule.capability)) forbidden.push(rule.capability);
    }
  }
  return forbidden;
}

// The scope of a goal.
//
// `effects` is the list of the actions the goal asks for, each with the
// numbers and targets of the clause that asked for it. `prohibited` is the
// list of the actions the goal forbade. `question` says the goal asked
// something rather than requested something.
export function deriveScope(objective) {
  if (!plainText(objective, 2000) || objective.trim().length === 0) deny('INVALID_MUSE_OBJECTIVE');
  const raw = objective.trim();
  const numbers = readNumbers(raw);
  const prohibited = readProhibitions(raw);
  const question = INTERROGATIVE.test(raw);
  const effects = [];
  if (!question) {
    for (const rule of EFFECT_RULES) {
      if (prohibited.includes(rule.capability)) continue;
      const match = rule.verb.exec(raw);
      if (!match) continue;
      const clause = clauseFrom(raw, match.index);
      effects.push(Object.freeze({
        id: rule.id,
        capability: rule.capability,
        statement: rule.statement,
        numbers: Object.freeze(readNumbers(clause).map(item => item.value)),
        targets: Object.freeze(readTargets(clause))
      }));
    }
  }
  return Object.freeze({
    schema: SCOPE_SCHEMA,
    objective: raw,
    question,
    numbers: Object.freeze(numbers.map(item => Object.freeze(item))),
    effects: Object.freeze(effects),
    prohibited: Object.freeze(prohibited)
  });
}

// The scope of one action, as the person would be shown it: the destination,
// the amount and the version, taken from the arguments the plan will really
// use. These are the trusted arguments — they are inside the plan, and the
// approval the person grants is bound to the digest of the plan that carries
// them.
export function actionScope(input) {
  if (input === null || typeof input !== 'object') return Object.freeze({ destination: [], amount: [], version: [] });
  const destination = [];
  const amount = [];
  const version = [];
  const walk = (value, key) => {
    const versionKey = typeof key === 'string' && VERSION_KEY.test(key);
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (versionKey) version.push(value);
      else amount.push(value);
      return;
    }
    if (typeof value === 'string') {
      if (versionKey) {
        for (const item of readNumbers(value)) if (Number.isSafeInteger(item.value)) version.push(item.value);
        return;
      }
      if (typeof key === 'string' && AMOUNT_KEY.test(key)) {
        for (const item of readNumbers(value)) if (Number.isSafeInteger(item.value)) amount.push(item.value);
        return;
      }
      const isDestinationKey = typeof key === 'string' && DESTINATION_KEY.test(key);
      if (isDestinationKey || (key === null && TARGET_TOKEN.test(value) && !NOT_A_TARGET.has(value.toLowerCase()))) {
        if (TARGET_TOKEN.test(value) && !NOT_A_TARGET.has(value.toLowerCase())) destination.push(value);
      }
      return;
    }
    if (Array.isArray(value)) { value.forEach(item => walk(item, key)); return; }
    if (value !== null && typeof value === 'object') {
      for (const [childKey, child] of Object.entries(value)) walk(child, childKey);
    }
  };
  walk(input, null);
  const numbers = [...new Set([...amount, ...version])];
  return Object.freeze({
    destination: Object.freeze([...new Set(destination)]),
    amount: Object.freeze([...new Set(amount)]),
    version: Object.freeze([...new Set(version)]),
    numbers: Object.freeze(numbers)
  });
}

// Two targets are the same target when they are equal, or when one carries
// the other ("alice" inside "alice@example.com"). They are never the same
// when they are simply different people.
function sameTarget(a, b) {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left === right || left.includes(right) || right.includes(left);
}

function sameSet(want, got, equal) {
  if (want.length !== got.length) return false;
  const remaining = [...got];
  for (const value of want) {
    const at = remaining.findIndex(candidate => equal(value, candidate));
    if (at < 0) return false;
    remaining.splice(at, 1);
  }
  return true;
}

// Check one action against the scope of the goal.
//
// This is the gate in front of a handler. It answers the question "is this the
// action the person asked for?" and it answers it from the goal's own words
// and the arguments the plan will really use — never from the reply, and
// never from the model's say-so.
export function checkActionScope(scope, { capability, input } = {}) {
  if (!scope || scope.schema !== SCOPE_SCHEMA) deny('INVALID_MUSE_SCOPE');
  if (typeof capability !== 'string') deny('INVALID_MUSE_SCOPE');
  if (scope.prohibited.includes(capability)) {
    return Object.freeze({
      ok: false,
      code: 'THE_GOAL_FORBIDS_THIS_ACTION',
      detail: `the goal forbids ${capability}`
    });
  }
  const effect = scope.effects.find(entry => entry.capability === capability);
  if (!effect) {
    // The goal asked for nothing this capability would do. The action is
    // outside the goal, and the goal is what the person approved.
    return Object.freeze({
      ok: false,
      code: 'THE_ACTION_WAS_NOT_ASKED_FOR',
      detail: `the goal does not ask for ${capability}`
    });
  }
  const action = actionScope(input);
  if (!sameSet(effect.numbers, action.amount, (a, b) => a === b)) {
    return Object.freeze({
      ok: false,
      code: 'THE_AMOUNT_CHANGED',
      detail: `the goal named ${JSON.stringify(effect.numbers)} and the action carries ${JSON.stringify(action.amount)}`,
      expected: Object.freeze([...effect.numbers]),
      actual: Object.freeze([...action.amount])
    });
  }
  if (!sameSet(effect.targets, action.destination, sameTarget)) {
    return Object.freeze({
      ok: false,
      code: 'THE_TARGET_CHANGED',
      detail: `the goal named ${JSON.stringify(effect.targets)} and the action carries ${JSON.stringify(action.destination)}`,
      expected: Object.freeze([...effect.targets]),
      actual: Object.freeze([...action.destination])
    });
  }
  return Object.freeze({ ok: true, action: Object.freeze({ ...action }) });
}
