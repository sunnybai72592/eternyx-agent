import { createHash } from 'node:crypto';
import { openMissionProjection, MISSION_PROJECTION_SCHEMA } from './mission-projection.mjs';
import { openDecisionExplanation, DECISION_EXPLANATION_SCHEMA } from './decision-explanation.mjs';

// The mission console.
//
// The three surfaces built so far answer three questions about a mission, and
// a person has to hold all three at once to make sense of them:
//
//   1. What did the system say it would do?      (the expectation contract)
//   2. What is actually happening, and what did
//      it cost, and how did it end?              (the mission projection)
//   3. Why did it do that?                       (the decision explanation)
//
// and, when the re-engagement record is connected:
//
//   4. What is a human being asked about it?    (the stale mandate record)
//
// Reading them separately means three round trips, three shapes and three
// chances to show half a story. The console is the surface that puts them on
// one screen, so that the promise, the progress and the reason can be read
// against each other.
//
// Two rules govern what the console is allowed to do:
//
//   1. It assembles, it does not write. Every sentence in the console is a
//      rendering of a machine-checkable clause or a field a record carries.
//      There is no prose written by a model here either, and the console says
//      so in its evidence.
//
//   2. It refuses rather than half-answers. If the chain does not verify, the
//      console says nothing at all rather than showing the parts that happen
//      to be readable. If two contracts exist for one mission, or the mission
//      has no run, the console refuses instead of picking one.
//
// What this does not close, and it is in the evidence as well: the console
// shows the records and not the world, so it can be right about the log and
// wrong about the cause; there is no user identity behind it, so the operator
// scope is a scope and not a person; it is a local rehearsal over SQLite
// stores, so it demonstrates nothing about a hosted run; and no model was
// called, nothing was rendered to one, and no external channel was contacted.
export const MISSION_CONSOLE_SCHEMA = 'eternyx-mission-console-v1';

export const CONSOLE_REFUSALS = Object.freeze([
  'MISSION_CONSOLE_LOCKED',
  'INVALID_CONSOLE_SOURCE',
  'INVALID_CONSOLE_SCOPE',
  'INVALID_CONSOLE_REQUEST',
  'CONSOLE_CHAIN_INVALID',
  'CONSOLE_MISSION_UNKNOWN',
  'CONSOLE_AMBIGUOUS'
]);

const deny = code => { throw Error(code); };
const sha = value => createHash('sha256').update(value).digest('hex');
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const label = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const scopeOK = value => exact(value, ['actor', 'tenant']) && label(value.actor) && label(value.tenant);
const hasMethods = (source, methods) => source !== null && typeof source === 'object' && methods.every(method => typeof source[method] === 'function');

export function openMissionConsole(sources, { mode = 'locked', scope } = {}) {
  if (mode !== 'local-rehearsal') deny('MISSION_CONSOLE_LOCKED');
  if (!scopeOK(scope)) deny('INVALID_CONSOLE_SCOPE');
  if (sources === null || typeof sources !== 'object') deny('INVALID_CONSOLE_SOURCE');
  if (!hasMethods(sources.runtime, ['state', 'stateHash', 'runs'])) deny('INVALID_CONSOLE_SOURCE');
  if (!hasMethods(sources.ledger, ['state', 'charges'])) deny('INVALID_CONSOLE_SOURCE');
  if (!hasMethods(sources.contracts, ['list', 'get'])) deny('INVALID_CONSOLE_SOURCE');
  if (!hasMethods(sources.chain, ['verify', 'missionEntries'])) deny('INVALID_CONSOLE_SOURCE');
  // The re-engagement record is an optional source. A console without it can
  // still show the promise, the progress and the reason, and it says so
  // rather than pretending that nothing is waiting for a human.
  if (sources.reengagements !== undefined && sources.reengagements !== null && !hasMethods(sources.reengagements, ['list'])) deny('INVALID_CONSOLE_SOURCE');

  const projection = openMissionProjection(sources, { mode: 'local-rehearsal', scope });
  const explanation = openDecisionExplanation(sources.chain, { mode: 'local-rehearsal' });

  // The promise: what the system said it would do before it did it.
  //
  // The rendering is the contract's own template rendering of its
  // machine-checkable clauses. The console does not rewrite it and does not
  // improve it, because a smoother sentence is a weaker claim.
  function promiseFor(missionId) {
    const contracts = sources.contracts.list().filter(contract => contract && contract.mandateId === missionId);
    if (contracts.length > 1) deny('CONSOLE_AMBIGUOUS');
    if (contracts.length === 0) return null;
    const contract = contracts[0];
    return {
      contractId: contract.id,
      contractHash: contract.contractHash,
      state: contract.state,
      goal: contract.rendering.goal,
      attempt: contract.rendering.attempt,
      done: contract.rendering.done,
      ask: contract.rendering.ask,
      limits: [...contract.rendering.limits],
      clauses: contract.clauses.length,
      kept: contract.settlement ? contract.settlement.kept : null
    };
  }

  // What is waiting for a human about this mission.
  //
  // The re-engagement record is read, not written. The console shows the
  // record the watcher made and says nothing more about it than the record
  // says, because the record is the only thing here that knows what a human
  // is being asked.
  function reEngagementFor(missionId) {
    if (!sources.reengagements) return null;
    const open = sources.reengagements.list().filter(record => record && record.mandateId === missionId && record.state !== 'resolved');
    if (open.length > 1) deny('CONSOLE_AMBIGUOUS');
    if (open.length === 0) return null;
    const record = open[0];
    const facts = record.facts && typeof record.facts === 'object' ? record.facts : {};
    return {
      id: record.id,
      mandateId: record.mandateId,
      state: record.state,
      reasons: Array.isArray(facts.reasons) ? facts.reasons : [],
      quietMs: typeof facts.quietMs === 'number' ? facts.quietMs : null,
      waitingMs: typeof facts.waitingMs === 'number' ? facts.waitingMs : null,
      ask: Array.isArray(record.ask) ? record.ask : []
    };
  }

  // One screen for one mission.
  //
  // The three surfaces are read together and refused together. If the chain
  // does not verify, the console refuses before it shows the promise, because
  // a promise beside a broken history is a screen that argues with itself.
  function view(request) {
    if (!exact(request, ['missionId'])) deny('INVALID_CONSOLE_REQUEST');
    const missionId = request.missionId;
    if (!label(missionId)) deny('INVALID_CONSOLE_REQUEST');

    const verified = sources.chain.verify();
    if (!verified || verified.valid !== true) deny('CONSOLE_CHAIN_INVALID');

    let projected;
    try {
      projected = projection.project({ missionId });
    } catch (error) {
      if (error instanceof Error && error.message === 'PROJECTION_MISSION_UNKNOWN') deny('CONSOLE_MISSION_UNKNOWN');
      if (error instanceof Error && error.message === 'PROJECTION_AMBIGUOUS') deny('CONSOLE_AMBIGUOUS');
      throw error;
    }

    const promise = promiseFor(missionId);
    const trace = explanation.trace({ missionId });

    const unknowns = [...projected.unknowns];
    if (!promise) unknowns.push('No expectation contract was stated for this mission, so the console cannot show what it was promised.');
    if (trace.decisions.length === 0) unknowns.push('The record holds no decision for this mission, so the console cannot show why anything was done.');
    if (!projected.outcome.promiseChecked) unknowns.push('The contract was never settled, so what the system promised and what it did have not been compared.');
    if (!sources.reengagements) unknowns.push('No re-engagement record is connected to this console, so it cannot show what is waiting for a human.');

    const body = {
      missionId,
      promise,
      progress: projected.progress,
      cost: projected.cost,
      outcome: projected.outcome,
      decisions: trace.decisions,
      reEngagement: reEngagementFor(missionId),
      evidence: projected.evidence,
      unknowns,
      sources: sources.reengagements
        ? ['expectation-contract', 'mission-projection', 'decision-explanation', 'stale-mandate']
        : ['expectation-contract', 'mission-projection', 'decision-explanation']
    };
    const consoleHash = sha(['mission-console-v1', JSON.stringify(body)].join('\u0000'));
    return Object.freeze({
      schema: MISSION_CONSOLE_SCHEMA,
      ...body,
      consoleHash,
      projectionSchema: MISSION_PROJECTION_SCHEMA,
      explanationSchema: DECISION_EXPLANATION_SCHEMA,
      derivedFrom: 'the recorded state only'
    });
  }

  // One question about one decision.
  //
  // The console checks what the record cannot answer before it answers
  // anything, so a person is never shown a confident reply to a question the
  // record does not support.
  function ask(request) {
    if (!exact(request, ['missionId', 'decisionId', 'question'])) deny('INVALID_CONSOLE_REQUEST');
    const { missionId, decisionId, question } = request;
    if (!label(missionId) || !label(decisionId)) deny('INVALID_CONSOLE_REQUEST');
    if (typeof question !== 'string' || question.length === 0 || question.length > 1000) deny('INVALID_CONSOLE_REQUEST');
    const unsupported = explanation.unsupported({ missionId, question });
    const result = explanation.explain({ missionId, decisionId });
    return { schema: MISSION_CONSOLE_SCHEMA, missionId, decisionId, question, answerable: unsupported.answerable, reasons: unsupported.reasons, refusedKinds: unsupported.refusedKinds, answer: result.answer, unknowns: result.unknowns, grounds: result.grounds, derivedFrom: 'the audit chain only' };
  }

  // Every mission the runtime holds.
  function missions() {
    return sources.runtime.runs(1000).map(run => run.id);
  }

  // Everything a human is being asked, across every mission.
  //
  // The console reads the re-engagement records and does not produce them. It
  // cannot say whether the watcher has run, so when the records are connected
  // it still names that as something it cannot know.
  function waiting() {
    if (!sources.reengagements) {
      return {
        connected: false,
        waiting: [],
        unknowns: ['No re-engagement record is connected to this console, so it cannot show what is waiting for a human.']
      };
    }
    const records = sources.reengagements.list().filter(record => record && record.state !== 'resolved');
    return {
      connected: true,
      waiting: records.map(record => {
        const facts = record.facts && typeof record.facts === 'object' ? record.facts : {};
        return {
          id: record.id,
          mandateId: record.mandateId,
          state: record.state,
          reasons: Array.isArray(facts.reasons) ? facts.reasons : [],
          quietMs: typeof facts.quietMs === 'number' ? facts.quietMs : null,
          waitingMs: typeof facts.waitingMs === 'number' ? facts.waitingMs : null,
          ask: Array.isArray(record.ask) ? record.ask : []
        };
      }),
      unknowns: ['The console shows the re-engagement records it was given. It cannot show whether the watcher that writes them has run.']
    };
  }

  function evidence() {
    return {
      missionConsoleExercised: true,
      consoleAssembledFromRecords: true,
      consoleShowsPromiseProgressAndReasonTogether: true,
      consoleRefusesBrokenChain: true,
      consoleNamesWhatItCannotSay: true,
      consoleSurfacesWhatIsWaitingForAHuman: sources.reengagements !== undefined && sources.reengagements !== null,
      summaryModelWritten: false,
      worldChecked: false,
      userIdentityBehindConsole: false,
      externalChannelContacted: false,
      hostedVerified: false,
      modelCalls: 0
    };
  }

  return Object.freeze({
    view,
    ask,
    missions,
    waiting,
    evidence,
    schema: MISSION_CONSOLE_SCHEMA,
    refusals: CONSOLE_REFUSALS
  });
}
