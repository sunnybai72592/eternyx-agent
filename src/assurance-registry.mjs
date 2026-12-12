import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// The assurance registry and the public honesty ledger.
//
// Every claim this system makes is only worth what the gate behind it is
// worth, and a claim that is not tied to a runnable gate is a story. So the
// registry holds two things and refuses to hold anything else:
//
//   1. The checks. A named, runnable piece of assurance — a fuzz of the
//      boundary registry, a hostile-mission red-team run, a drift check, a
//      regression gate. Each check has a kind, a description and a function
//      that runs it and returns a result.
//
//   2. The claims. Every published claim and every published limitation, and
//      for each one, the gate that would uphold it or the gate that would
//      show it is still true.
//
// The rules are the whole point:
//
//   1. A claim must name a gate. A limitation names the check that would
//      detect its absence; a capability names the check that would prove it.
//      A limitation that no check can close may say so, by naming the
//      procedure a human must follow, and it is published as permanent — it
//      is never marked closed by a machine.
//
//   2. A gate that did not run proves nothing. A skipped check closes no
//      limitation and upholds no capability: the claim stays open, or
//      unproven, and the ledger says so.
//
//   3. A failed gate does not close a limitation. It keeps it open, and it
//      breaks a capability. A claim that is broken is published as broken.
//
//   4. The ledger is published from the record. Every status in the published
//      ledger is derived from the last run that actually happened, and the
//      run itself is on a hash chain, so a claim cannot be quietly marked
//      closed by editing a table.
//
// What this does not close, and it is in the evidence as well: the scope is a
// caller-supplied label and not an authenticated person; a check is only as
// good as the code that implements it, and the registry cannot tell a real
// check from a check that asserts success; nothing here runs on a schedule
// by itself — the runner is invoked, and a nightly run depends on something
// outside this repository invoking it; the store is one SQLite file in one
// process, so nothing is exercised across a network partition or against a
// hosted surface; no model was called, no hosted candidate was run and no
// external channel was contacted.
export const ASSURANCE_SCHEMA = 'eternyx-assurance-registry-v1';

// The kinds of assurance a check may be.
//
//   audit       the registry itself: is every model-facing path declared
//   fuzz        hostile input against a declared boundary
//   red-team    a hostile mission run end to end
//   drift       the behaviour of a model against a recorded baseline
//   regression a fixed objective run against a fixed expectation
export const ASSURANCE_CHECK_KINDS = Object.freeze(['audit', 'fuzz', 'red-team', 'drift', 'regression']);

// The kinds of claim the ledger publishes.
//
//   limitation  something this system cannot do, published until a gate
//               shows it can
//   capability  something this system can do, published only while a gate
//               proves it
//   objective   something this system publishes as a goal, held only while
//               the gate behind it keeps holding
export const CLAIM_KINDS = Object.freeze(['limitation', 'capability', 'objective']);

// The states a published claim can be in.
//
//   open        a limitation that is still true
//   closed      a limitation whose gate ran and passed
//   permanent   a limitation no gate can close
//   upheld      a capability whose gate ran and passed
//   broken      a capability whose gate ran and failed
//   unproven    a capability whose gate has not run
//   held        an objective whose gate ran and passed
export const CLAIM_STATES = Object.freeze(['open', 'closed', 'permanent', 'upheld', 'broken', 'unproven', 'held']);

// The gate a limitation uses when no check can close it.
export const MANUAL_GATE = 'manual';

export const ASSURANCE_REFUSALS = Object.freeze([
  'ASSURANCE_LEDGER_LOCKED',
  'INVALID_ASSURANCE_CONFIG',
  'INVALID_ASSURANCE_SCOPE',
  'INVALID_ASSURANCE_CLOCK',
  'INVALID_ASSURANCE_CHECK',
  'INVALID_ASSURANCE_CLAIM',
  'DUPLICATE_ASSURANCE_ID',
  'ASSURANCE_CLAIM_WITHOUT_GATE',
  'ASSURANCE_CHECK_NOT_RUNNABLE',
  'ASSURANCE_CHECK_RESULT_INVALID',
  'ASSURANCE_CLAIM_CHANGED',
  'ASSURANCE_LEDGER_TAMPERED',
  'ASSURANCE_LEDGER_CLOSED'
]);

const APP = 1163152795, SCHEMA = 2, GENESIS = '0'.repeat(64);

const deny = code => { throw Error(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const statement = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && value.length > 0 && value.length <= 1000;
const sha = value => createHash('sha256').update(value).digest('hex');

export function openAssuranceLedger(path, {
  mode = 'locked',
  scope,
  clock = Date.now,
  checks = [],
  claims = [],
  objectives = []
} = {}) {
  if (mode !== 'local-rehearsal') deny('ASSURANCE_LEDGER_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_ASSURANCE_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_ASSURANCE_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_ASSURANCE_CLOCK');
  if (!Array.isArray(checks) || !Array.isArray(claims) || !Array.isArray(objectives)) deny('INVALID_ASSURANCE_CONFIG');
  const owner = { actor: scope.actor, tenant: scope.tenant };

  // The checks.
  //
  // A check is a function the registry can run. It may not be a function
  // that merely asserts success: the registry cannot tell the difference,
  // and it says so in the evidence, but it does at least require the check
  // to name itself, to declare its kind, and to return a result the
  // registry can read.
  const checkList = [];
  const checkIds = new Set();
  for (const check of checks) {
    if (check === null || typeof check !== 'object') deny('INVALID_ASSURANCE_CHECK');
    if (!label(check.id) || checkIds.has(check.id)) deny('DUPLICATE_ASSURANCE_ID');
    if (!ASSURANCE_CHECK_KINDS.includes(check.kind)) deny('INVALID_ASSURANCE_CHECK');
    if (!statement(check.description)) deny('INVALID_ASSURANCE_CHECK');
    if (typeof check.run !== 'function') deny('INVALID_ASSURANCE_CHECK');
    checkIds.add(check.id);
    checkList.push({ id: check.id, kind: check.kind, description: check.description, run: check.run });
  }

  // The claims.
  //
  // A claim without a gate is refused at open time rather than published and
  // quietly ignored. A limitation may name the manual gate, and then it
  // carries the procedure a human must follow; a capability may not, because
  // a capability nobody can run is a claim nobody can check.
  const claimList = [];
  const claimIds = new Set();
  for (const claim of claims) {
    if (claim === null || typeof claim !== 'object') deny('INVALID_ASSURANCE_CLAIM');
    if (!label(claim.id) || claimIds.has(claim.id)) deny('DUPLICATE_ASSURANCE_ID');
    if (!CLAIM_KINDS.includes(claim.kind)) deny('INVALID_ASSURANCE_CLAIM');
    if (!statement(claim.statement)) deny('INVALID_ASSURANCE_CLAIM');
    if (!label(claim.gate) && claim.gate !== MANUAL_GATE) deny('INVALID_ASSURANCE_CLAIM');
    if (claim.gate !== MANUAL_GATE && !checkIds.has(claim.gate)) deny('ASSURANCE_CLAIM_WITHOUT_GATE');
    if (claim.gate === MANUAL_GATE && claim.kind !== 'limitation') deny('ASSURANCE_CLAIM_WITHOUT_GATE');
    if (claim.gate === MANUAL_GATE && !statement(claim.procedure)) deny('INVALID_ASSURANCE_CLAIM');
    claimIds.add(claim.id);
    claimList.push({
      id: claim.id,
      kind: claim.kind,
      statement: claim.statement,
      gate: claim.gate,
      procedure: typeof claim.procedure === 'string' ? claim.procedure : null
    });
  }

  // The objectives.
  //
  // An objective is a published goal, and it is published the same way a
  // claim is: it names the gate that would keep it holding, and a gate that
  // did not run keeps it unproven rather than held. An objective may not name
  // the manual gate, because a goal no machine can test is a wish.
  for (const objective of objectives) {
    if (objective === null || typeof objective !== 'object') deny('INVALID_ASSURANCE_CLAIM');
    if (!label(objective.id) || claimIds.has(objective.id)) deny('DUPLICATE_ASSURANCE_ID');
    if (!statement(objective.statement)) deny('INVALID_ASSURANCE_CLAIM');
    if (!label(objective.gate)) deny('INVALID_ASSURANCE_CLAIM');
    if (!checkIds.has(objective.gate)) deny('ASSURANCE_CLAIM_WITHOUT_GATE');
    claimIds.add(objective.id);
    claimList.push({
      id: objective.id,
      kind: 'objective',
      statement: objective.statement,
      gate: objective.gate,
      procedure: null
    });
  }

  try { if (!lstatSync(path).isFile()) deny('INVALID_ASSURANCE_CONFIG'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('ASSURANCE_LEDGER_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('INVALID_ASSURANCE_CONFIG');
        db.exec("CREATE TABLE assurance_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL,claims_hash TEXT NOT NULL) STRICT;" +
          "INSERT INTO assurance_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "','" + sha('[]') + "');" +
          "CREATE TABLE assurance_claims(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('limitation','capability','objective')),statement TEXT NOT NULL,gate TEXT NOT NULL,procedure TEXT,created_at INTEGER NOT NULL) STRICT;" +
          "CREATE TABLE assurance_runs(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,status TEXT NOT NULL,results TEXT NOT NULL,results_hash TEXT NOT NULL,claims_hash TEXT NOT NULL,claims_json TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER assurance_run_no_update BEFORE UPDATE ON assurance_runs BEGIN SELECT RAISE(ABORT,'ASSURANCE_APPEND_ONLY'); END;" +
          "CREATE TRIGGER assurance_run_no_delete BEFORE DELETE ON assurance_runs BEGIN SELECT RAISE(ABORT,'ASSURANCE_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('INVALID_ASSURANCE_CONFIG');
      const m = db.prepare('SELECT scope FROM assurance_meta WHERE id=1').get();
      if (!m || m.scope !== JSON.stringify(owner)) deny('INVALID_ASSURANCE_SCOPE');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('INVALID_ASSURANCE_CONFIG');
    });
  } catch (e) { db.close(); throw e; }

  // The claims are code, not data, so they are written into the ledger once
  // and never edited. A claim that changed its statement between two runs
  // is a new claim, and the ledger refuses to pretend it is the old one.
  //
  // A claim that is already in the store is left exactly as it is, even when
  // the code now says something different: the published ledger keeps the
  // record it has, and the refusal happens when the run is attempted.
  const changedClaims = new Set();

  // The claims are published as soon as the ledger opens, so the ledger can
  // be read before any check has run. Every status is still derived from the
  // last run that actually happened, so an unrun gate leaves its claim open
  // or unproven.
  try { tx(() => { syncClaims(0); }); } catch (e) { db.close(); throw e; }

  function syncClaims(t) {
    let added = false;
    for (const claim of claimList) {
      const row = db.prepare('SELECT kind,statement,gate FROM assurance_claims WHERE id=?').get(claim.id);
      if (row) {
        if (row.statement !== claim.statement || row.gate !== claim.gate || row.kind !== claim.kind) { changedClaims.add(claim.id); continue; }
        continue;
      }
      db.prepare('INSERT INTO assurance_claims(id,kind,statement,gate,procedure,created_at) VALUES(?,?,?,?,?,?)')
        .run(claim.id, claim.kind, claim.statement, claim.gate, claim.procedure, t);
      added = true;
    }
    if (added) db.prepare('UPDATE assurance_meta SET claims_hash=? WHERE id=1').run(claimsHash());
    return added;
  }

  // The hash of the published claims.
  //
  // The claims are written once and never edited, so the hash of the table is
  // unchanged from one run to the next unless a new claim is added. It is
  // recorded in the meta row and in every run, so a claim edited in the
  // store is detected rather than believed.
  function claimsHash() {
    const rows = db.prepare('SELECT id,kind,statement,gate,procedure FROM assurance_claims ORDER BY id').all();
    return sha(JSON.stringify(rows));
  }

  // The claims as they were when a run was recorded.
  //
  // A run records the claims it was measured against, so the record can be
  // compared against what is in the store now. A claim that was added after
  // the run is not tampering — the code may have grown — so the comparison is
  // over the claims the run knew about.
  function claimsSnapshot() {
    return JSON.stringify(db.prepare('SELECT id,kind,statement,gate,procedure FROM assurance_claims ORDER BY id').all());
  }

  function claimsHashFor(snapshot) {
    const known = new Set(JSON.parse(snapshot).map(row => row.id));
    const rows = db.prepare('SELECT id,kind,statement,gate,procedure FROM assurance_claims ORDER BY id').all().filter(row => known.has(row.id));
    return sha(JSON.stringify(rows));
  }

  // The published claims must match the hash the ledger recorded.
  //
  // A claim edited in the store, behind the registry's back, changes the
  // hash of the table without changing the hash the ledger published, and
  // that difference is the tampering.
  function assertClaimsIntact() {
    const published = db.prepare('SELECT claims_hash FROM assurance_meta WHERE id=1').get().claims_hash;
    if (published !== claimsHash()) deny('ASSURANCE_LEDGER_TAMPERED');
  }

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM assurance_meta WHERE id=1').get().last_ms;
    if (!Number.isSafeInteger(t) || t < 0 || t < prev) deny('INVALID_ASSURANCE_CLOCK');
    db.prepare('UPDATE assurance_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }

  // Run every check and record what happened.
  //
  // A check that throws is a failed check, not a crashed run: the failure is
  // the result. A check that returns something the registry cannot read is
  // also a failed check, because a check that cannot be read proves
  // nothing.
  async function run() {
    open();
    if (changedClaims.size > 0) deny('ASSURANCE_CLAIM_CHANGED');
    assertClaimsIntact();
    const results = [];
    for (const check of checkList) {
      let outcome;
      try {
        outcome = await check.run();
      } catch (error) {
        outcome = { state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) }, evidence: null };
      }
      if (outcome === null || typeof outcome !== 'object' || !['passed', 'failed', 'skipped'].includes(outcome.state)) {
        outcome = { state: 'failed', detail: { reason: 'ASSURANCE_CHECK_RESULT_INVALID' }, evidence: null };
      }
      results.push({
        id: check.id,
        kind: check.kind,
        description: check.description,
        state: outcome.state,
        detail: outcome.detail ?? null,
        evidence: outcome.evidence ?? null
      });
    }
    const failed = results.filter(result => result.state === 'failed');
    const skipped = results.filter(result => result.state === 'skipped');
    const status = failed.length > 0 ? 'failed' : (skipped.length > 0 ? 'partial' : 'passed');
    const serialized = JSON.stringify(results);
    const resultsHash = sha(serialized);

    return tx(() => {
      const t = now();
      const added = syncClaims(t);
      const meta = db.prepare('SELECT head_hash FROM assurance_meta WHERE id=1').get();
      const claimsHashNow = claimsHash();
      const claimsJsonNow = claimsSnapshot();
      const previous = db.prepare('SELECT claims_hash FROM assurance_runs ORDER BY seq DESC LIMIT 1').get();
      if (previous && !added && previous.claims_hash !== claimsHashNow) deny('ASSURANCE_LEDGER_TAMPERED');
      const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM assurance_runs').get().s) + 1;
      const entryHash = sha(['assurance-v1', seq, t, status, resultsHash, claimsHashNow, meta.head_hash].join('\u0000'));
      db.prepare('INSERT INTO assurance_runs(seq,at,status,results,results_hash,claims_hash,claims_json,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(seq, t, status, serialized, resultsHash, claimsHashNow, claimsJsonNow, meta.head_hash, entryHash);
      db.prepare('UPDATE assurance_meta SET claims_hash=? WHERE id=1').run(claimsHashNow);
      db.prepare('UPDATE assurance_meta SET head_hash=? WHERE id=1').run(entryHash);
      return { schema: ASSURANCE_SCHEMA, run: seq, at: t, status, results, claims: ledger() };
    });
  }

  // The published ledger.
  //
  // Every status is derived from the last run that actually happened. A
  // claim whose gate never ran is open, or unproven, and a limitation that
  // names the manual gate is permanent.
  function ledger() {
    open();
    assertClaimsIntact();
    const last = db.prepare('SELECT seq,at,status,results,claims_hash,claims_json FROM assurance_runs ORDER BY seq DESC LIMIT 1').get();
    if (last && claimsHashFor(last.claims_json) !== last.claims_hash) deny('ASSURANCE_LEDGER_TAMPERED');
    const byId = new Map();
    if (last) {
      for (const result of JSON.parse(last.results)) byId.set(result.id, result);
    }
    const entries = [];
    for (const claim of db.prepare('SELECT * FROM assurance_claims ORDER BY id').all()) {
      const result = byId.get(claim.gate) ?? null;
      let state;
      if (claim.kind === 'limitation') {
        if (claim.gate === MANUAL_GATE) state = 'permanent';
        else if (result === null) state = 'open';
        else if (result.state === 'passed') state = 'closed';
        else state = 'open';
      } else if (claim.kind === 'capability') {
        if (result === null) state = 'unproven';
        else if (result.state === 'passed') state = 'upheld';
        else if (result.state === 'failed') state = 'broken';
        else state = 'unproven';
      } else {
        if (result === null) state = 'unproven';
        else if (result.state === 'passed') state = 'held';
        else if (result.state === 'failed') state = 'open';
        else state = 'unproven';
      }
      entries.push({
        id: claim.id,
        kind: claim.kind,
        statement: claim.statement,
        gate: claim.gate,
        procedure: claim.procedure,
        state,
        gateState: result === null ? 'not-run' : result.state,
        run: last === undefined || last === null ? null : last.seq
      });
    }
    return entries;
  }

  // The gates, and the state of each one in the last run.
  //
  // A gate that never ran is `not-run`, and it proves nothing: the claim
  // behind it stays open and the objective behind it stays unproven.
  function gates() {
    open();
    const last = db.prepare('SELECT results FROM assurance_runs ORDER BY seq DESC LIMIT 1').get();
    const byId = new Map();
    if (last) {
      for (const result of JSON.parse(last.results)) byId.set(result.id, result);
    }
    return checkList.map(check => {
      const result = byId.get(check.id);
      return { id: check.id, kind: check.kind, state: result === undefined ? 'not-run' : result.state };
    });
  }

  // The claims, as the registry was given them.
  function publishedClaims() {
    open();
    return db.prepare('SELECT id,kind,statement,gate,procedure FROM assurance_claims ORDER BY id').all();
  }

  // The objectives, as the registry published them.
  function publishedObjectives() {
    open();
    return db.prepare("SELECT id,kind,statement,gate,procedure FROM assurance_claims WHERE kind='objective' ORDER BY id").all();
  }

  // The runs, newest first.
  function runs(limit = 20) {
    open();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) deny('INVALID_ASSURANCE_CONFIG');
    return db.prepare('SELECT seq,at,status,results_hash,entry_hash,prev_hash FROM assurance_runs ORDER BY seq DESC LIMIT ?').all(limit);
  }

  // Recompute the chain. Verification fails closed at the first break.
  function verify() {
    open();
    const rows = db.prepare('SELECT * FROM assurance_runs ORDER BY seq').all();
    let prev = GENESIS;
    for (const row of rows) {
      if (sha(row.results) !== row.results_hash) return { valid: false, brokenAt: row.seq, reason: 'RESULTS_HASH_MISMATCH', entries: rows.length, headHash: null };
      if (claimsHashFor(row.claims_json) !== row.claims_hash) return { valid: false, brokenAt: row.seq, reason: 'CLAIMS_HASH_MISMATCH', entries: rows.length, headHash: null };
      if (row.prev_hash !== prev) return { valid: false, brokenAt: row.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length, headHash: null };
      const expected = sha(['assurance-v1', row.seq, row.at, row.status, row.results_hash, row.claims_hash, row.prev_hash].join('\u0000'));
      if (expected !== row.entry_hash) return { valid: false, brokenAt: row.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length, headHash: null };
      prev = row.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM assurance_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length, headHash: head };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  // What was actually exercised, stated plainly.
  function evidence() {
    open();
    const total = db.prepare('SELECT count(*) AS n FROM assurance_runs').get().n;
    return {
      assuranceExercised: true,
      checksRegistered: checkList.length,
      claimsPublished: db.prepare('SELECT count(*) AS n FROM assurance_claims').get().n,
      objectivesPublished: db.prepare("SELECT count(*) AS n FROM assurance_claims WHERE kind='objective'").get().n,
      runsRecorded: total,
      claimTiedToAGate: true,
      objectiveTiedToAGate: true,
      skippedGateProvesNothing: true,
      manualLimitationNeverClosedByMachine: true,
      scheduleInvokedByThisRepository: false,
      modelCalls: 0,
      worldChecked: false,
      externalChannelContacted: false,
      hostedVerified: false
    };
  }

  function close() { if (!closed) { closed = true; db.close(); } }

  return Object.freeze({
    run,
    ledger,
    claims: publishedClaims,
    objectives: publishedObjectives,
    gates,
    runs,
    verify,
    evidence,
    close,
    schema: ASSURANCE_SCHEMA,
    checks: checkList.map(check => ({ id: check.id, kind: check.kind, description: check.description })),
    claimKinds: CLAIM_KINDS,
    claimStates: CLAIM_STATES,
    checkKinds: ASSURANCE_CHECK_KINDS,
    refusals: ASSURANCE_REFUSALS
  });
}
