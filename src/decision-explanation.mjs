// The decision explanation.
//
// "Why did you do that?" is the question a person asks when a machine did
// something they did not expect. The dangerous way to answer it is to call a
// model and let it narrate. A narration is a plausible story, and a plausible
// story about somebody else's machine is exactly the thing that must not be
// presented as a reason.
//
// So this module does not narrate. It *assembles*. Every sentence in an
// explanation names the chain entry it came from, by sequence number and by
// entry hash, and every statement it makes is one of three things:
//
//   1. A fact the chain records. It is cited, and the citation is checkable
//      against the chain's own head hash.
//
//   2. A fact the chain does *not* record. It is named as an absence, in
//      plain language, rather than filled in. An explanation that says "the
//      record does not say why" is more useful than one that invents a why.
//
//   3. A consequence of the facts. These are the only inferences this module
//      makes, they are marked as such, and they are mechanical: a decision
//      that cites no grounds has no grounds, and a ground that appears after
//      the decision it supposedly justified cannot have justified it.
//
// The chain must verify before anything is explained. A broken chain is
// refused rather than narrated, because a chain that does not verify cannot
// support a claim about what happened.
//
// What this does not close, and it is in the evidence as well: the chain
// records an actor as a label and not as an authenticated principal, so an
// explanation can name who the record says acted and cannot prove who it
// was; no model was called and nothing was rendered to one; the explanation
// explains the record and not the world, so it can be right about the log
// and wrong about the reason.
export const DECISION_EXPLANATION_SCHEMA = 'eternyx-decision-explanation-v1';

// The kinds of entry this module understands.
//
// A `decision` is a record that took an action and says what it was based
// on. A `ground` is any entry a decision cites. Anything else is context.
export const ENTRY_ROLES = Object.freeze(['decision', 'ground', 'context']);

// The questions this module is willing to answer, and the ones it refuses.
//
// It answers questions about the record. It does not answer questions about
// the world, the intent of a person, or whether an outcome was good.
export const ANSWERABLE_QUESTIONS = Object.freeze([
  'what-was-decided',
  'why-was-it-decided',
  'what-did-it-depend-on',
  'who-did-the-record-name'
]);

export const REFUSED_QUESTIONS = Object.freeze([
  'was-it-right',
  'what-did-they-mean',
  'what-would-have-happened-otherwise',
  'who-really-is-the-actor'
]);

const deny = code => { throw Error(code); };
const note = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && value.length <= 1000;

// The decision id. It is a label the record itself carries, and it is not
// assumed to be unique across missions: the explanation is scoped to the
// mission it was asked about.
function decisionIdOf(entry) {
  const id = entry?.payload?.decisionId;
  return typeof id === 'string' && id.length > 0 && id.length <= 64 ? id : null;
}

// The grounds an entry cites.
//
// A ground is named either by the sequence number of the entry it rests on or
// by the entry's hash. A sequence can be re-pointed at a different entry in a
// rewritten chain, but the hash cannot: the hash commits to the entry, and
// the chain commits to the hash. A ground named by hash is therefore the
// stronger citation, and the explanation records which kind of citation each
// ground was.
function groundsOf(entry) {
  const raw = entry?.payload?.refs;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const refs = [];
  for (const item of raw) {
    if (Number.isSafeInteger(item) && item > 0) { refs.push({ kind: 'seq', value: item }); continue; }
    if (typeof item === 'string' && /^[0-9a-f]{64}$/.test(item)) { refs.push({ kind: 'hash', value: item }); continue; }
    deny('INVALID_EXPLANATION_REF');
  }
  return refs;
}

// The one-line description of an entry.
//
// It is a rendering of fields the entry actually carries. When the entry
// carries no human-readable field, the rendering says so rather than
// inventing a description.
function summarise(entry) {
  const payload = entry.payload ?? {};
  const parts = [];
  if (typeof payload.action === 'string' && payload.action.length > 0) parts.push(payload.action);
  if (typeof payload.tool === 'string' && payload.tool.length > 0) parts.push(`tool ${payload.tool}`);
  if (typeof payload.target === 'string' && payload.target.length > 0) parts.push(`target ${payload.target}`);
  if (typeof payload.outcome === 'string' && payload.outcome.length > 0) parts.push(`outcome ${payload.outcome}`);
  if (typeof payload.reason === 'string' && payload.reason.length > 0) parts.push(`because ${payload.reason}`);
  if (typeof payload.decision === 'string' && payload.decision.length > 0) parts.push(payload.decision);
  if (parts.length === 0) {
    return { text: `the record of "${entry.event}" carries no description of what was done`, described: false };
  }
  return { text: parts.join(', '), described: true };
}

export function openDecisionExplanation(chain, { mode = 'locked' } = {}) {
  if (mode !== 'local-rehearsal') deny('DECISION_EXPLANATION_LOCKED');
  if (!chain || typeof chain.missionEntries !== 'function' || typeof chain.verify !== 'function' || typeof chain.entryBySeq !== 'function') deny('INVALID_EXPLANATION_CHAIN');

  // Every entry of a mission, indexed by sequence and by hash.
  function loadMission(missionId) {
    const rows = chain.missionEntries(missionId, 1000);
    const bySeq = new Map();
    const byHash = new Map();
    for (const row of rows) {
      bySeq.set(row.seq, row);
      byHash.set(row.entryHash, row);
    }
    return { rows, bySeq, byHash };
  }

  // Resolve one citation.
  //
  // A citation that names nothing is not a weak ground. It is a broken
  // explanation, and the explanation is refused.
  function resolveRef(ref, index) {
    const entry = ref.kind === 'seq' ? index.bySeq.get(ref.value) : index.byHash.get(ref.value);
    if (!entry) deny(ref.kind === 'seq' ? 'EXPLANATION_GROUND_MISSING' : 'EXPLANATION_GROUND_HASH_UNKNOWN');
    return entry;
  }

  // Explain one decision.
  //
  // The decision is found by its id within the mission. Its grounds are
  // resolved and ordered. A ground that comes after the decision is refused,
  // because it cannot have been the basis of a decision that predates it.
  // Grounds that are themselves decisions are traced, so the explanation
  // reaches back to the earliest record the chain actually holds.
  function explain(request) {
    if (!request || typeof request !== 'object') deny('INVALID_EXPLANATION_REQUEST');
    const { missionId, decisionId } = request;
    if (typeof missionId !== 'string' || missionId.length < 1 || missionId.length > 64) deny('INVALID_EXPLANATION_REQUEST');
    if (typeof decisionId !== 'string' || decisionId.length < 1 || decisionId.length > 64) deny('INVALID_EXPLANATION_REQUEST');

    // The chain must verify. A chain that does not verify cannot support a
    // claim about what happened.
    const verified = chain.verify();
    if (!verified.valid) deny('EXPLANATION_CHAIN_INVALID');

    const index = loadMission(missionId);
    const decisions = index.rows.filter(row => decisionIdOf(row) === decisionId);
    if (decisions.length === 0) deny('DECISION_UNKNOWN');
    if (decisions.length > 1) deny('DECISION_AMBIGUOUS');

    const decision = decisions[0];
    const refs = groundsOf(decision);

    const steps = [];
    const bySeq = new Map();
    const seen = new Set([decision.seq]);
    const queue = refs.map(ref => ({ ref, from: decision.seq, depth: 0 }));
    while (queue.length > 0) {
      const item = queue.shift();
      const ground = resolveRef(item.ref, index);
      if (ground.seq >= item.from) deny('EXPLANATION_GROUND_AFTER_DECISION');
      if (seen.has(ground.seq)) {
        // The same record may be cited twice, once by sequence and once by
        // hash. Both citations are recorded: a citation that is dropped
        // because it duplicated another one is a citation the reader cannot
        // check.
        const existing = bySeq.get(ground.seq);
        if (existing && !existing.citedBy.some(c => c.kind === item.ref.kind && c.value === item.ref.value)) {
          existing.citedBy.push({ kind: item.ref.kind, value: item.ref.value });
        }
        continue;
      }
      seen.add(ground.seq);
      const summary = summarise(ground);
      const step = {
        seq: ground.seq,
        at: ground.at,
        actor: ground.actor,
        event: ground.event,
        text: summary.text,
        described: summary.described,
        entryHash: ground.entryHash,
        citedBy: [{ kind: item.ref.kind, value: item.ref.value }],
        role: decisionIdOf(ground) ? 'decision' : 'ground',
        depth: item.depth
      };
      bySeq.set(ground.seq, step);
      steps.push(step);
      if (decisionIdOf(ground)) {
        for (const ref of groundsOf(ground)) queue.push({ ref, from: ground.seq, depth: item.depth + 1 });
      }
    }

    // What the record does not say.
    //
    // These are the absences, named plainly. An explanation that reports a
    // reason it does not have is worse than one that reports the reason it
    // has and admits the rest is missing.
    const unknowns = [];
    const decisionPayload = decision.payload ?? {};
    if (typeof decisionPayload.reason !== 'string' || decisionPayload.reason.length === 0) unknowns.push('The decision records no reason.');
    if (refs.length === 0) unknowns.push('The decision cites no grounds.');
    if (steps.length === 0 && refs.length > 0) unknowns.push('None of the cited grounds could be traced.');
    unknowns.push('The chain records the actor as a label, so this names who the record says acted and cannot prove who it was.');
    unknowns.push('This explains the record, not the world, so it can be right about the log and wrong about the cause.');

    const answer = buildAnswer(decision, steps, unknowns);

    return {
      schema: DECISION_EXPLANATION_SCHEMA,
      missionId,
      decisionId,
      decision: {
        seq: decision.seq,
        at: decision.at,
        actor: decision.actor,
        event: decision.event,
        text: summarise(decision).text,
        entryHash: decision.entryHash
      },
      grounds: steps,
      answer,
      unknowns,
      chain: { valid: true, entries: verified.entries, headHash: verified.headHash },
      derivedFrom: 'the audit chain only'
    };
  }

  // The assembled answer.
  //
  // Every sentence carries its citation. The sentences are of three kinds and
  // they are marked: recorded facts, absences, and mechanical consequences.
  function buildAnswer(decision, steps, unknowns) {
    const sentences = [];
    const decisionSummary = summarise(decision);
    sentences.push({
      kind: 'recorded',
      text: `The record at sequence ${decision.seq} records that ${decision.actor} ${decisionSummary.text}.`,
      cites: [decision.seq]
    });
    for (const step of steps) {
      sentences.push({
        kind: 'recorded',
        text: `It rests on the record at sequence ${step.seq}, where ${step.actor} ${step.text}.`,
        cites: [step.seq]
      });
    }
    for (const unknown of unknowns) {
      sentences.push({ kind: 'absent', text: unknown, cites: [] });
    }
    if (steps.length > 0 && !unknowns.some(u => u.startsWith('The decision cites no grounds'))) {
      sentences.push({
        kind: 'consequence',
        text: `The decision is therefore explained by ${steps.length} recorded ground${steps.length === 1 ? '' : 's'}, and by nothing else the chain holds.`,
        cites: steps.map(step => step.seq)
      });
    }
    return sentences;
  }

  // Every decision in a mission, with its grounds, in chain order.
  function trace(request) {
    if (!request || typeof request !== 'object') deny('INVALID_EXPLANATION_REQUEST');
    const { missionId } = request;
    if (typeof missionId !== 'string' || missionId.length < 1 || missionId.length > 64) deny('INVALID_EXPLANATION_REQUEST');
    const verified = chain.verify();
    if (!verified.valid) deny('EXPLANATION_CHAIN_INVALID');
    const index = loadMission(missionId);
    const decisions = index.rows.filter(row => decisionIdOf(row) !== null);
    return {
      schema: DECISION_EXPLANATION_SCHEMA,
      missionId,
      decisions: decisions.map(decision => {
        const steps = [];
        const seen = new Set([decision.seq]);
        const queue = groundsOf(decision).map(ref => ({ ref, from: decision.seq }));
        while (queue.length > 0) {
          const item = queue.shift();
          const ground = resolveRef(item.ref, index);
          if (ground.seq >= item.from) deny('EXPLANATION_GROUND_AFTER_DECISION');
          if (seen.has(ground.seq)) continue;
          seen.add(ground.seq);
          const summary = summarise(ground);
          steps.push({ seq: ground.seq, actor: ground.actor, event: ground.event, text: summary.text, entryHash: ground.entryHash, role: decisionIdOf(ground) ? 'decision' : 'ground' });
          if (decisionIdOf(ground)) for (const ref of groundsOf(ground)) queue.push({ ref, from: ground.seq });
        }
        return {
          decisionId: decisionIdOf(decision),
          seq: decision.seq,
          at: decision.at,
          actor: decision.actor,
          event: decision.event,
          text: summarise(decision).text,
          entryHash: decision.entryHash,
          grounds: steps
        };
      }),
      chain: { valid: true, entries: verified.entries, headHash: verified.headHash }
    };
  }

  // The questions this record cannot answer.
  //
  // The console asks this before it offers an answer, so that a person is
  // never shown a confident reply to a question the record does not support.
  function unsupported(request) {
    if (!request || typeof request !== 'object') deny('INVALID_EXPLANATION_REQUEST');
    const { missionId, question } = request;
    if (typeof missionId !== 'string' || missionId.length < 1 || missionId.length > 64) deny('INVALID_EXPLANATION_REQUEST');
    if (typeof question !== 'string' || !note(question)) deny('INVALID_EXPLANATION_REQUEST');
    const index = loadMission(missionId);
    const reasons = [];
    if (index.rows.length === 0) reasons.push('The chain holds no entries for this mission.');
    const decisions = index.rows.filter(row => decisionIdOf(row) !== null);
    if (decisions.length === 0) reasons.push('The chain holds no decision for this mission.');
    const reasons_ = decisions.filter(row => typeof row.payload?.reason !== 'string' || row.payload.reason.length === 0);
    if (reasons_.length > 0) reasons.push(`${reasons_.length} of the recorded decisions carry no reason.`);
    const labels = new Set(index.rows.map(row => row.actor));
    if (labels.size > 0) reasons.push('Every actor in this record is a label, not an authenticated principal.');
    const refusals = REFUSED_QUESTIONS.filter(kind => question.toLowerCase().includes(kind.replace(/-/g, ' ').split(' ')[0]));
    return {
      missionId,
      question,
      answerable: reasons.length === 0,
      reasons,
      refusedKinds: refusals,
      answerableKinds: ANSWERABLE_QUESTIONS
    };
  }

  function evidence() {
    return {
      decisionExplanationExercised: true,
      explanationAssembledFromChain: true,
      explanationCitesEveryRecordedFact: true,
      explanationNamesWhatItCannotSay: true,
      narrationModelWritten: false,
      actorIdentityProven: false,
      externalChannelContacted: false,
      hostedVerified: false,
      modelCalls: 0
    };
  }

  return Object.freeze({
    explain, trace, unsupported, evidence,
    schema: DECISION_EXPLANATION_SCHEMA,
    roles: ENTRY_ROLES,
    answerableQuestions: ANSWERABLE_QUESTIONS,
    refusedQuestions: REFUSED_QUESTIONS
  });
}
