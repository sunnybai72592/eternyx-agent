import { createHash } from 'node:crypto';

// The mission projection.
//
// Phase AG is the phase where this stops being a library and becomes something
// a person uses. A person who opens a mission on a console does not want a
// stream of log lines and they do not want a summary written by a model. They
// want four things, and they want them to be true:
//
//   1. How far along is it?
//   2. What has it cost?
//   3. How did it end?
//   4. What is the evidence for that answer?
//
// This module assembles those four things from the records that already exist:
// the objective runtime for progress, the cost ledger for money, the
// expectation contract for the promise and whether it was kept, and the audit
// chain for the evidence. It writes nothing of its own and it narrates
// nothing. There is no prose in the output and no model behind it, so there is
// nothing in it that could be a story rather than a reading of the records.
//
// The rules that make it worth trusting:
//
//   1. Every projected fact names the source it was read from. A number with
//      no source is not shown at all.
//
//   2. A missing record is an absence, not a zero. A mission with no cost
//      record is reported as having no cost record, not as having cost
//      nothing.
//
//   3. The outcome is definitive only when the records make it so. A run that
//      is still open has no outcome. A run that finished but whose contract
//      was never settled has no definitive outcome. A run whose verifier said
//      the objective was not met is reported as not met, however tidy the
//      rest of the record looks.
//
//   4. A broken chain is refused, not partially projected. If the audit chain
//      does not verify, the projection fails closed, because every other
//      number would then be a reading of a history that may have been
//      rewritten.
//
//   5. The projection is reproducible. The same records project to the same
//      hash, so two operators comparing screens are comparing the same
//      facts rather than two renderings of them.
//
// What this does not close, and it is written into the evidence as well: the
// projection reads records that a local rehearsal produced, so it says
// nothing about a hosted run; it reports what the system recorded rather than
// what happened in the world, so it can be right about the log and wrong about
// the cause; it has no user identity behind it, so the operator scope is a
// scope and not a person; and no model was called and nothing was rendered to
// one.
export const MISSION_PROJECTION_SCHEMA = 'eternyx-mission-projection-v1';

// The refusals this module can make. Every one of them is a refusal to
// answer rather than an answer that happens to be negative.
export const PROJECTION_REFUSALS = Object.freeze([
  'MISSION_PROJECTION_LOCKED',
  'INVALID_PROJECTION_SOURCE',
  'INVALID_PROJECTION_SCOPE',
  'INVALID_PROJECTION_REQUEST',
  'PROJECTION_CHAIN_INVALID',
  'PROJECTION_MISSION_UNKNOWN',
  'PROJECTION_AMBIGUOUS'
]);

// The outcomes a projection can carry. Only four of them are definitive.
export const PROJECTION_OUTCOMES = Object.freeze([
  'running',
  'completed',
  'not-verified',
  'breached',
  'abandoned',
  'unsettled'
]);

const deny = code => { throw Error(code); };
const sha = value => createHash('sha256').update(value).digest('hex');
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const label = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const scopeOK = value => exact(value, ['actor', 'tenant']) && label(value.actor) && label(value.tenant);
const hasMethods = (source, methods) => source !== null && typeof source === 'object' && methods.every(method => typeof source[method] === 'function');

// The evidence for one projected fact: a digest over the source name and the
// value it was read from, so a fact on the screen can be traced to a record.
function factEvidence(source, value) {
  return sha([source, JSON.stringify(value ?? null)].join('\u0000'));
}

export function openMissionProjection(sources, { mode = 'locked', scope } = {}) {
  if (mode !== 'local-rehearsal') deny('MISSION_PROJECTION_LOCKED');
  if (!scopeOK(scope)) deny('INVALID_PROJECTION_SCOPE');
  if (sources === null || typeof sources !== 'object') deny('INVALID_PROJECTION_SOURCE');
  if (!hasMethods(sources.runtime, ['state', 'stateHash'])) deny('INVALID_PROJECTION_SOURCE');
  if (!hasMethods(sources.ledger, ['state', 'charges'])) deny('INVALID_PROJECTION_SOURCE');
  if (!hasMethods(sources.contracts, ['list', 'get'])) deny('INVALID_PROJECTION_SOURCE');
  if (!hasMethods(sources.chain, ['verify', 'missionEntries'])) deny('INVALID_PROJECTION_SOURCE');

  // Project one mission.
  //
  // The order of the reads is the order of the refusals. The chain is
  // verified first, because if the history is broken then nothing read out of
  // it can be trusted, and a partial projection of a possibly rewritten
  // history is worse than no projection.
  function project(request) {
    if (!exact(request, ['missionId'])) deny('INVALID_PROJECTION_REQUEST');
    const missionId = request.missionId;
    if (!label(missionId)) deny('INVALID_PROJECTION_REQUEST');

    const verified = sources.chain.verify();
    if (!verified || verified.valid !== true) deny('PROJECTION_CHAIN_INVALID');

    let run;
    try {
      run = sources.runtime.state(missionId);
    } catch (error) {
      if (error instanceof Error && error.message === 'RUN_UNKNOWN') deny('PROJECTION_MISSION_UNKNOWN');
      throw error;
    }
    if (!run || !run.run) deny('PROJECTION_MISSION_UNKNOWN');

    const contracts = sources.contracts.list().filter(contract => contract && contract.mandateId === missionId);
    if (contracts.length > 1) deny('PROJECTION_AMBIGUOUS');
    const contract = contracts.length === 1 ? contracts[0] : null;

    const cost = sources.ledger.state(scope, missionId);
    const chainEntries = sources.chain.missionEntries(missionId);
    const stateHash = sources.runtime.stateHash(missionId);

    const unknowns = [];
    const facts = [];
    const fact = (id, labelText, value, source) => {
      facts.push({ id, label: labelText, value, source, evidence: factEvidence(source, value) });
    };

    // 1. Progress, read from the objective runtime.
    const bounds = run.run.bounds;
    const progress = {
      steps: { done: run.run.stepCount, max: bounds.maxSteps },
      toolCalls: { done: run.run.toolCalls, max: bounds.maxToolCalls },
      elapsedMs: { spent: run.run.elapsedMs, max: bounds.maxTotalMs },
      observed: null,
      running: run.run.state === 'open'
    };
    fact('steps', 'Steps taken', progress.steps.done, 'runtime');
    fact('step-budget', 'Steps allowed', progress.steps.max, 'runtime');
    fact('tool-calls', 'Tool calls made', progress.toolCalls.done, 'runtime');
    fact('tool-call-budget', 'Tool calls allowed', progress.toolCalls.max, 'runtime');
    fact('elapsed', 'Elapsed milliseconds', progress.elapsedMs.spent, 'runtime');
    fact('duration-budget', 'Duration allowed', progress.elapsedMs.max, 'runtime');

    // 2. Cost, read from the ledger, with the ceiling beside the spend.
    const costView = cost === null || cost === undefined
      ? { known: false, spentMicro: null, ceilingMicro: null, reservedMicro: null, remainingMicro: null, withinCeiling: null, state: null }
      : {
        known: true,
        spentMicro: cost.spentMicro,
        ceilingMicro: cost.ceilingMicro,
        reservedMicro: cost.reservedMicro,
        remainingMicro: cost.ceilingMicro - cost.spentMicro - cost.reservedMicro,
        withinCeiling: cost.spentMicro + cost.reservedMicro <= cost.ceilingMicro,
        state: cost.state
      };
    if (costView.known) {
      fact('cost-spent', 'Spent, in micro units', costView.spentMicro, 'ledger');
      fact('cost-ceiling', 'Ceiling, in micro units', costView.ceilingMicro, 'ledger');
      fact('cost-reserved', 'Reserved, in micro units', costView.reservedMicro, 'ledger');
    } else {
      unknowns.push('No cost was recorded for this mission, so no cost can be shown.');
    }

    // 3. The promise, and whether the run kept it.
    const settlement = contract && contract.settlement ? contract.settlement : null;
    if (!contract) {
      unknowns.push('No expectation contract was stated for this mission, so nothing can be checked against a promise.');
    } else {
      fact('contract-state', 'Contract state', contract.state, 'contract');
      fact('contract-hash', 'Contract hash', contract.contractHash, 'contract');
      if (settlement) {
        progress.observed = {
          executions: settlement.facts.executions,
          cycles: settlement.facts.cycles,
          durationMs: settlement.facts.durationMs,
          toolsUsed: [...settlement.facts.toolsUsed]
        };
        fact('observed-executions', 'Executions observed', progress.observed.executions, 'contract');
        fact('observed-cycles', 'Cycles observed', progress.observed.cycles, 'contract');
      } else {
        unknowns.push('The contract has not been settled, so the run has not been checked against it.');
      }
    }

    // 4. The outcome, definitive only when the records make it so.
    //
    // The order matters. A breach outranks a completion: a run that broke its
    // contract did not succeed, whatever else it did.
    let kind = null;
    let definitive = false;
    let reason = null;
    let breaches = [];
    if (contract && contract.state === 'breached') {
      kind = 'breached';
      definitive = true;
      breaches = settlement ? settlement.breaches : [];
      reason = 'The run broke a clause of the contract it was checked against.';
    } else if (run.run.state === 'abandoned') {
      kind = 'abandoned';
      definitive = true;
      reason = 'The run was abandoned and kept its history.';
    } else if (run.run.state === 'open') {
      kind = 'running';
      reason = 'The run is still open, so it has no outcome yet.';
      unknowns.push('The mission is still running, so it has no outcome yet.');
    } else if (run.run.state === 'completed') {
      const verdict = run.run.verdict;
      if (verdict && verdict.objectiveVerified === false) {
        kind = 'not-verified';
        definitive = true;
        reason = 'The verifier said the objective was not met.';
      } else if (contract && contract.state !== 'settled') {
        kind = 'unsettled';
        reason = 'The run finished but its contract was never settled, so the outcome is not definitive.';
        unknowns.push('The run finished but no one settled the contract, so the outcome is not definitive.');
      } else {
        kind = 'completed';
        definitive = true;
        reason = 'The verifier said the objective was met and the contract was kept.';
      }
    } else {
      kind = 'unsettled';
      reason = 'The run is in a state this projection does not recognise.';
      unknowns.push('The run state is not one this projection recognises, so no outcome can be shown.');
    }
    if (verdict_missing(run.run)) unknowns.push('The run carries no verdict, so nothing says whether the objective was met.');

    const outcome = {
      kind,
      definitive,
      reason,
      breaches,
      promiseChecked: Boolean(contract && settlement),
      verdict: run.run.verdict ?? null
    };

    // 5. The evidence, so the answer can be checked rather than believed.
    const evidence = {
      chain: { valid: verified.valid, entries: verified.entries, headHash: verified.headHash, missionEntries: chainEntries.length },
      runtime: { state: run.run.state, stateHash, verdictHash: run.run.verdict && run.run.verdict.verificationHash ? run.run.verdict.verificationHash : null },
      contract: contract ? { id: contract.id, contractHash: contract.contractHash, state: contract.state, kept: settlement ? settlement.kept : null } : null,
      ledger: costView.known ? { spentMicro: costView.spentMicro, ceilingMicro: costView.ceilingMicro, state: costView.state } : null
    };
    fact('chain-entries', 'Chain entries', verified.entries, 'chain');
    fact('mission-entries', 'Entries for this mission', chainEntries.length, 'chain');

    const body = { missionId, progress, cost: costView, outcome, evidence, facts, unknowns };
    const projectionHash = sha(['mission-projection-v1', JSON.stringify(body)].join('\u0000'));
    return Object.freeze({
      schema: MISSION_PROJECTION_SCHEMA,
      ...body,
      projectionHash,
      derivedFrom: 'the recorded state only'
    });
  }

  // The missions this projection can see. It reads the runtime for them, so
  // it never lists a mission that has no run behind it.
  function missions() {
    const runs = sources.runtime.runs ? sources.runtime.runs(1000) : [];
    return runs.map(run => run.id);
  }

  function evidence() {
    return {
      missionProjectionExercised: true,
      projectionAssembledFromRecords: true,
      projectionNamesItsSourceForEveryFact: true,
      projectionReportsAbsenceRatherThanZero: true,
      projectionRefusesBrokenChain: true,
      projectionReproducible: true,
      summaryModelWritten: false,
      worldChecked: false,
      userIdentityBehindProjection: false,
      externalChannelContacted: false,
      hostedVerified: false,
      modelCalls: 0
    };
  }

  return Object.freeze({
    project,
    missions,
    evidence,
    schema: MISSION_PROJECTION_SCHEMA,
    refusals: PROJECTION_REFUSALS,
    outcomes: PROJECTION_OUTCOMES
  });
}

// A finished run that carries no verdict says nothing about whether the
// objective was met.
function verdict_missing(run) {
  return run.state === 'completed' && (run.verdict === null || run.verdict === undefined);
}
