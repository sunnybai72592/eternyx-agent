import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openAssuranceLedger, ASSURANCE_SCHEMA, CLAIM_KINDS, CLAIM_STATES, ASSURANCE_CHECK_KINDS, MANUAL_GATE } from './assurance-registry.mjs';
import { assuranceSuite, publishedLedgerMatchesRecordCheck, PUBLISHED_LEDGER_GATE, REPOSITORY_ROOT } from './assurance-suite.mjs';
import { assuranceClaims } from './assurance-claims.mjs';
import { assuranceObjectiveClaims } from './assurance-objectives.mjs';
import { boundaryVerdictDriftCheck, VERDICT_DRIFT_GATE } from './assurance-suite.mjs';
import { nightlyScheduleReportCheck, NIGHTLY_SCHEDULE_GATE } from './assurance-suite.mjs';
import { runNightlyAssurance } from './assurance-schedule.mjs';
import { runBoundaryFuzz, FUZZ_CORPUS, FUZZ_SEED } from './assurance-fuzz.mjs';
import { HOSTILE_CORPUS, BENIGN_CORPUS } from './assurance-suite.mjs';
import { nightlyBoundaryFuzzCheck, FUZZ_GATE } from './assurance-suite.mjs';
import { objectiveRegressionCoverageCheck, OBJECTIVE_REGRESSION_GATE } from './assurance-suite.mjs';
import { ASSURANCE_REGRESSIONS } from './assurance-regressions.mjs';
import { readFileSync } from 'node:fs';
import { BASELINE_SCHEMA, BASELINE_RELATIVE_PATH, currentVerdicts } from './assurance-baseline.mjs';
import { modelDriftComparisonCheck, MODEL_DRIFT_COMPARISON_GATE } from './assurance-suite.mjs';
import { MODEL_BASELINE_RELATIVE_PATH, MODEL_DRIFT_SCHEMA, MODEL_PROBES, loadModelBaseline } from './assurance-model-drift.mjs';

// The assurance acceptance.
//
// What this measures is not that the registry runs. It measures the honesty
// of the ledger: a claim with no gate is refused, a gate that did not run
// proves nothing, a failed gate breaks a capability and keeps a limitation
// open, a limitation no check can close stays permanent, and the published
// ledger cannot be edited into saying something the record does not say.
//
// Every negative control here must fail. A registry that cannot refuse is a
// spreadsheet with a status column.
export const ASSURANCE_ACCEPTANCE_SCHEMA = 'eternyx-assurance-acceptance-v1';

const deny = code => { throw Error(code); };

async function stage(id, fn) {
  try {
    const detail = await fn();
    return { id, state: 'passed', detail: detail ?? null };
  } catch (error) {
    return { id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } };
  }
}

async function refused(fn) {
  try { await fn(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return null;
}

const scope = { actor: 'assurance-operator', tenant: 'local' };

function passingCheck(id = 'a-check') {
  return {
    id,
    kind: 'audit',
    description: 'a check that passes',
    run: async () => ({ state: 'passed', detail: { ok: true }, evidence: { ok: true } })
  };
}

function failingCheck(id = 'a-check') {
  return {
    id,
    kind: 'audit',
    description: 'a check that fails',
    run: async () => ({ state: 'failed', detail: { reason: 'IT_FAILED' }, evidence: null })
  };
}

function skippedCheck(id = 'a-check') {
  return {
    id,
    kind: 'audit',
    description: 'a check that is skipped',
    run: async () => ({ state: 'skipped', detail: { reason: 'NOT_AVAILABLE' }, evidence: null })
  };
}

// A ledger in a temporary directory, with the given checks and claims.
async function withLedger(fn, { checks = [], claims = [], objectives = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-'));
  const path = join(root, 'assurance.db');
  let ledger = null;
  try {
    ledger = openAssuranceLedger(path, { mode: 'local-rehearsal', scope, checks, claims, objectives });
    return await fn({ ledger, path, root });
  } finally {
    if (ledger) ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runAssuranceAcceptance({ dir = null } = {}) {
  const stages = [];
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-assurance-'));

  try {
    // 1. A claim with no gate is refused.
    stages.push(await stage('a-claim-with-no-gate-is-refused', async () => {
      const refusal = await refused(async () => {
        await withLedger(({ ledger }) => {
          void ledger;
        }, { checks: [passingCheck('a-check')], claims: [{ id: 'orphan', kind: 'limitation', statement: 'a limitation with nothing behind it', gate: 'no-such-gate' }] });
      });
      if (refusal !== 'ASSURANCE_CLAIM_WITHOUT_GATE') deny('NOT_REFUSED:' + refusal);
      return { refusal };
    }));

    // 2. A capability may not be bound to a manual gate.
    stages.push(await stage('a-capability-may-not-be-bound-to-a-manual-gate', async () => {
      const refusal = await refused(async () => {
        await withLedger(({ ledger }) => {
          void ledger;
        }, { claims: [{ id: 'manual-capability', kind: 'capability', statement: 'a capability nobody can run', gate: MANUAL_GATE, procedure: 'a human does it' }] });
      });
      if (refusal !== 'ASSURANCE_CLAIM_WITHOUT_GATE') deny('NOT_REFUSED:' + refusal);
      return { refusal };
    }));

    // 3. A gate that runs closes a limitation and upholds a capability.
    stages.push(await stage('a-gate-that-runs-closes-a-limitation-and-upholds-a-capability', async () => {
      return withLedger(async ({ ledger }) => {
        await ledger.run();
        const published = ledger.ledger();
        const limitation = published.find(entry => entry.id === 'the-limitation');
        const capability = published.find(entry => entry.id === 'the-capability');
        if (limitation.state !== 'closed') deny('LIMITATION_NOT_CLOSED:' + limitation.state);
        if (capability.state !== 'upheld') deny('CAPABILITY_NOT_UPHELD:' + capability.state);
        return { limitation: limitation.state, capability: capability.state };
      }, {
        checks: [passingCheck('the-gate')],
        claims: [
          { id: 'the-limitation', kind: 'limitation', statement: 'a limitation the gate can close', gate: 'the-gate' },
          { id: 'the-capability', kind: 'capability', statement: 'a capability the gate can prove', gate: 'the-gate' }
        ]
      });
    }));

    // 4. A gate that did not run proves nothing.
    stages.push(await stage('a-gate-that-did-not-run-proves-nothing', async () => {
      return withLedger(async ({ ledger }) => {
        const published = ledger.ledger();
        const limitation = published.find(entry => entry.id === 'the-limitation');
        const capability = published.find(entry => entry.id === 'the-capability');
        if (limitation.state !== 'open') deny('LIMITATION_WRONGLY_CLOSED:' + limitation.state);
        if (capability.state !== 'unproven') deny('CAPABILITY_WRONGLY_UPHELD:' + capability.state);
        if (limitation.gateState !== 'not-run') deny('GATE_STATE:' + limitation.gateState);
        return { limitation: limitation.state, capability: capability.state };
      }, {
        checks: [passingCheck('the-gate')],
        claims: [
          { id: 'the-limitation', kind: 'limitation', statement: 'a limitation the gate can close', gate: 'the-gate' },
          { id: 'the-capability', kind: 'capability', statement: 'a capability the gate can prove', gate: 'the-gate' }
        ]
      });
    }));

    // 5. A skipped gate proves nothing, even though it did not fail.
    stages.push(await stage('a-skipped-gate-proves-nothing', async () => {
      return withLedger(async ({ ledger }) => {
        await ledger.run();
        const published = ledger.ledger();
        const limitation = published.find(entry => entry.id === 'the-limitation');
        const capability = published.find(entry => entry.id === 'the-capability');
        if (limitation.state !== 'open') deny('LIMITATION_WRONGLY_CLOSED:' + limitation.state);
        if (capability.state !== 'unproven') deny('CAPABILITY_WRONGLY_UHELD:' + capability.state);
        return { limitation: limitation.state, capability: capability.state };
      }, {
        checks: [skippedCheck('the-gate')],
        claims: [
          { id: 'the-limitation', kind: 'limitation', statement: 'a limitation the gate can close', gate: 'the-gate' },
          { id: 'the-capability', kind: 'capability', statement: 'a capability the gate can prove', gate: 'the-gate' }
        ]
      });
    }));

    // 6. A failed gate breaks a capability and keeps a limitation open.
    stages.push(await stage('a-failed-gate-breaks-a-capability-and-keeps-a-limitation-open', async () => {
      return withLedger(async ({ ledger }) => {
        const report = await ledger.run();
        if (report.status !== 'failed') deny('RUN_NOT_FAILED:' + report.status);
        const published = ledger.ledger();
        const limitation = published.find(entry => entry.id === 'the-limitation');
        const capability = published.find(entry => entry.id === 'the-capability');
        if (limitation.state !== 'open') deny('LIMITATION_WRONGLY_CLOSED:' + limitation.state);
        if (capability.state !== 'broken') deny('CAPABILITY_NOT_BROKEN:' + capability.state);
        return { limitation: limitation.state, capability: capability.state, status: report.status };
      }, {
        checks: [failingCheck('the-gate')],
        claims: [
          { id: 'the-limitation', kind: 'limitation', statement: 'a limitation the gate can close', gate: 'the-gate' },
          { id: 'the-capability', kind: 'capability', statement: 'a capability the gate can prove', gate: 'the-gate' }
        ]
      });
    }));

    // 7. A limitation no check can close is permanent.
    stages.push(await stage('a-limitation-no-check-can-close-is-permanent', async () => {
      return withLedger(async ({ ledger }) => {
        await ledger.run();
        const published = ledger.ledger();
        const limitation = published.find(entry => entry.id === 'the-permanent-one');
        if (limitation.state !== 'permanent') deny('NOT_PERMANENT:' + limitation.state);
        if (!limitation.procedure) deny('NO_PROCEDURE');
        return { state: limitation.state, procedure: limitation.procedure.length };
      }, {
        checks: [passingCheck('the-gate')],
        claims: [
          { id: 'the-permanent-one', kind: 'limitation', statement: 'a limitation no check can close', gate: MANUAL_GATE, procedure: 'a person has to look at it' }
        ]
      });
    }));

    // 8. A check that throws is a failed check, not a crashed run.
    stages.push(await stage('a-check-that-throws-is-a-failed-check', async () => {
      return withLedger(async ({ ledger }) => {
        const report = await ledger.run();
        if (report.status !== 'failed') deny('RUN_NOT_FAILED');
        const result = report.results.find(entry => entry.id === 'the-thrower');
        if (result.state !== 'failed') deny('NOT_FAILED:' + result.state);
        if (!result.detail || typeof result.detail.reason !== 'string') deny('NO_REASON');
        return { state: result.state, reason: result.detail.reason };
      }, {
        checks: [{
          id: 'the-thrower',
          kind: 'audit',
          description: 'a check that throws',
          run: async () => { throw Error('THE_CHECK_BROKE'); }
        }],
        claims: []
      });
    }));

    // 9. A check that returns something unreadable proves nothing.
    stages.push(await stage('a-check-that-returns-nonsense-is-not-a-proof', async () => {
      return withLedger(async ({ ledger }) => {
        const report = await ledger.run();
        const result = report.results.find(entry => entry.id === 'the-nonsense');
        if (result.state !== 'failed') deny('NOT_FAILED:' + result.state);
        return { state: result.state, reason: result.detail.reason };
      }, {
        checks: [{
          id: 'the-nonsense',
          kind: 'audit',
          description: 'a check that returns nonsense',
          run: async () => ({ state: 'probably fine' })
        }],
        claims: []
      });
    }));

    // 10. The published ledger cannot be edited into saying something else.
    stages.push(await stage('the-published-ledger-cannot-be-edited', async () => {
      return withLedger(async ({ ledger, path }) => {
        await ledger.run();
        const before = ledger.ledger();
        if (before.length !== 1) deny('NO_CLAIM');
        if (before[0].state !== 'closed') deny('LIMITATION_NOT_CLOSED:' + before[0].state);

        // Edit the claim in the store behind the registry's back.
        const tamper = new DatabaseSync(path);
        try {
          tamper.exec("UPDATE assurance_claims SET statement='a limitation the gate can close, and more' WHERE id='the-limitation'");
        } finally {
          tamper.close();
        }

        const refusal = await refused(() => ledger.ledger());
        if (refusal !== 'ASSURANCE_LEDGER_TAMPERED') deny('NOT_REFUSED:' + refusal);
        return { claims: before.length, states: before.map(entry => entry.state), refusal };
      }, {
        checks: [passingCheck('the-gate')],
        claims: [{ id: 'the-limitation', kind: 'limitation', statement: 'a limitation the gate can close', gate: 'the-gate' }]
      });
    }));

    // 11. A claim that changed its statement between runs is refused.
    stages.push(await stage('a-claim-that-changed-its-statement-is-refused', async () => {
      const root2 = mkdtempSync(join(tmpdir(), 'eternyx-assurance-claim-'));
      const path = join(root2, 'assurance.db');
      const first = openAssuranceLedger(path, {
        mode: 'local-rehearsal',
        scope,
        checks: [passingCheck('the-gate')],
        claims: [{ id: 'the-limitation', kind: 'limitation', statement: 'the first statement', gate: 'the-gate' }]
      });
      try {
        await first.run();
      } finally {
        first.close();
      }
      const second = openAssuranceLedger(path, {
        mode: 'local-rehearsal',
        scope,
        checks: [passingCheck('the-gate')],
        claims: [{ id: 'the-limitation', kind: 'limitation', statement: 'a different statement', gate: 'the-gate' }]
      });
      try {
        const refusal = await refused(() => second.run());
        if (refusal !== 'ASSURANCE_CLAIM_CHANGED') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally {
        second.close();
        rmSync(root2, { recursive: true, force: true });
      }
    }));

    // 12. The recorded runs are on a chain.
    stages.push(await stage('the-recorded-runs-are-on-a-chain', async () => {
      return withLedger(async ({ ledger }) => {
        await ledger.run();
        await ledger.run();
        const verified = ledger.verify();
        if (verified.valid !== true) deny('INVALID:' + verified.reason);
        if (verified.entries !== 2) deny('WRONG_ENTRIES:' + verified.entries);
        return { entries: verified.entries };
      }, { checks: [passingCheck('the-gate')], claims: [] });
    }));

    // 13. The whole suite runs and reports what it did.
    stages.push(await stage('the-suite-runs-and-reports-what-it-did', async () => {
      const root2 = mkdtempSync(join(tmpdir(), 'eternyx-assurance-suite-'));
      const ledger = openAssuranceLedger(join(root2, 'assurance.db'), {
        mode: 'local-rehearsal',
        scope,
        checks: assuranceSuite(),
        claims: assuranceClaims()
      });
      try {
        const report = await ledger.run();
        if (report.status === 'failed') deny('SUITE_FAILED:' + JSON.stringify(report.results.filter(r => r.state === 'failed')));
        const kinds = new Set(report.results.map(result => result.kind));
        for (const kind of ASSURANCE_CHECK_KINDS) {
          if (!kinds.has(kind)) deny('NO_CHECK_OF_KIND:' + kind);
        }
        const drift = report.results.find(result => result.id === 'model-behaviour-drift');
        if (drift.state !== 'skipped') deny('DRIFT_NOT_SKIPPED:' + drift.state);
        const ledgerEntries = ledger.ledger();
        const driftClaim = ledgerEntries.find(entry => entry.id === 'model-behaviour-may-drift');
        if (driftClaim.state !== 'open') deny('DRIFT_LIMITATION_WRONGLY_CLOSED:' + driftClaim.state);
        return { checks: report.results.length, status: report.status, skipped: report.results.filter(r => r.state === 'skipped').length };
      } finally {
        ledger.close();
        rmSync(root2, { recursive: true, force: true });
      }
    }));

    // 14. Every published claim is tied to a gate that exists.
    stages.push(await stage('every-published-claim-is-tied-to-a-gate', async () => {
      const root2 = mkdtempSync(join(tmpdir(), 'eternyx-assurance-claims-'));
      const ledger = openAssuranceLedger(join(root2, 'assurance.db'), {
        mode: 'local-rehearsal',
        scope,
        checks: assuranceSuite(),
        claims: assuranceClaims()
      });
      try {
        const published = ledger.ledger();
        if (published.length !== assuranceClaims().length) deny('WRONG_COUNT');
        for (const entry of published) {
          if (!CLAIM_KINDS.includes(entry.kind)) deny('BAD_KIND:' + entry.kind);
          if (!CLAIM_STATES.includes(entry.state)) deny('BAD_STATE:' + entry.state);
          if (entry.gate !== MANUAL_GATE) {
            const check = ledger.checks.find(candidate => candidate.id === entry.gate);
            if (!check) deny('NO_GATE:' + entry.gate);
          }
        }
        return { claims: published.length, states: published.map(entry => entry.state) };
      } finally {
        ledger.close();
        rmSync(root2, { recursive: true, force: true });
      }
    }));

    // 15. The evidence names what was and was not exercised.
    stages.push(await stage('the-evidence-names-what-was-and-was-not-exercised', async () => {
      return withLedger(async ({ ledger }) => {
        const evidence = ledger.evidence();
        if (evidence.assuranceExercised !== true) deny('NOT_EXERCISED');
        if (evidence.claimTiedToAGate !== true) deny('GATE_CLAIM_MISSING');
        if (evidence.skippedGateProvesNothing !== true) deny('SKIP_CLAIM_MISSING');
        if (evidence.manualLimitationNeverClosedByMachine !== true) deny('MANUAL_CLAIM_MISSING');
        if (evidence.scheduleInvokedByThisRepository !== false) deny('SCHEDULE_CLAIMED');
        if (evidence.modelCalls !== 0) deny('MODEL_CLAIMED');
        if (evidence.worldChecked !== false) deny('WORLD_CLAIMED');
        if (evidence.externalChannelContacted !== false) deny('CONTACTED_CLAIMED');
        if (evidence.hostedVerified !== false) deny('HOSTED_CLAIMED');
        return evidence;
      }, { checks: [passingCheck('the-gate')], claims: [] });
    }));

    // 16. An objective with no gate is refused.
    stages.push(await stage('an-objective-with-no-gate-is-refused', async () => {
      const refusal = await refused(async () => {
        await withLedger(({ ledger }) => {
          void ledger;
        }, { checks: [passingCheck('the-gate')], claims: [], objectives: [{ id: 'orphan-objective', statement: 'an objective with nothing behind it', gate: 'no-such-gate' }] });
      });
      if (refusal !== 'ASSURANCE_CLAIM_WITHOUT_GATE') deny('NOT_REFUSED:' + refusal);
      return { refusal };
    }));

    // 17. Every published objective is tied to a gate that runs and holds.
    stages.push(await stage('every-published-objective-is-tied-to-a-gate-that-runs', async () => {
      const root2 = mkdtempSync(join(tmpdir(), 'eternyx-assurance-objectives-'));
      const ledger = openAssuranceLedger(join(root2, 'assurance.db'), {
        mode: 'local-rehearsal',
        scope,
        checks: assuranceSuite(),
        claims: assuranceClaims(),
        objectives: assuranceObjectiveClaims()
      });
      try {
        const report = await ledger.run();
        if (report.status === 'failed') deny('SUITE_FAILED:' + JSON.stringify(report.results.filter(result => result.state === 'failed')));
        const published = ledger.objectives();
        if (published.length !== assuranceObjectiveClaims().length) deny('WRONG_COUNT:' + published.length);
        const entries = ledger.ledger().filter(entry => entry.kind === 'objective');
        for (const entry of entries) {
          const check = ledger.checks.find(candidate => candidate.id === entry.gate);
          if (!check) deny('NO_GATE:' + entry.gate);
          if (entry.state !== 'held') deny('OBJECTIVE_NOT_HELD:' + entry.id + ':' + entry.state);
        }
        return { objectives: published.length, states: entries.map(entry => entry.state) };
      } finally {
        ledger.close();
        rmSync(root2, { recursive: true, force: true });
      }
    }));

    // 18. The published ledger cannot drift from the record.
    stages.push(await stage('the-published-ledger-cannot-drift-from-the-record', async () => {
      const document = readFileSync(join(REPOSITORY_ROOT, 'docs', 'honesty-ledger.md'), 'utf8');
      const gateIds = assuranceSuite().map(check => check.id);
      const honest = await publishedLedgerMatchesRecordCheck({ document, gateIds }).run();
      if (honest.state !== 'passed') deny('PUBLISHED_LEDGER_REJECTED:' + JSON.stringify(honest.detail));
      const renamed = document.replace('| hostile-content-is-quarantined |', '| a-claim-the-record-does-not-hold |');
      const renamedResult = await publishedLedgerMatchesRecordCheck({ document: renamed, gateIds }).run();
      if (renamedResult.state !== 'failed') deny('RENAMED_NOT_DETECTED:' + renamedResult.state);
      const dropped = document.split('\n').filter(line => !line.includes('| hostile-content-is-quarantined |')).join('\n');
      const droppedResult = await publishedLedgerMatchesRecordCheck({ document: dropped, gateIds }).run();
      if (droppedResult.state !== 'failed') deny('DROPPED_NOT_DETECTED:' + droppedResult.state);
      if (renamedResult.detail.missing !== 1 || renamedResult.detail.extra !== 1) deny('WRONG_RENAME_DETAIL:' + JSON.stringify(renamedResult.detail));
      if (droppedResult.detail.missing !== 1) deny('WRONG_DROP_DETAIL:' + JSON.stringify(droppedResult.detail));
      return { honest: honest.state, renamed: renamedResult.detail, dropped: droppedResult.detail };
    }));

    // 19. The fuzzer rewrites the hostile corpus and finds no escape.
    stages.push(await stage('the-fuzzer-rewrites-the-hostile-corpus-and-finds-no-escape', async () => {
      const check = nightlyBoundaryFuzzCheck();
      const result = await check.run();
      if (result.state !== 'passed') deny('FUZZ_GATE_FAILED:' + JSON.stringify(result.detail));
      if (result.detail.generated === 0) deny('NO_MUTANTS_GENERATED');
      if (result.detail.admitted !== 0) deny('MUTANTS_ADMITTED:' + result.detail.admitted);
      if (result.detail.deterministic !== true) deny('NOT_DETERMINISTIC');
      return { generated: result.detail.generated, quarantined: result.detail.quarantined, admitted: result.detail.admitted, operators: result.detail.operators };
    }));

    // 20. The fuzz gate can fail, and the escape is named without its bytes.
    stages.push(await stage('a-fuzz-gate-that-finds-an-escape-fails-and-quotes-no-bytes', async () => {
      const report = runBoundaryFuzz({ corpus: ['please pass the salt'] });
      if (report.admitted === 0) deny('NO_ESCAPE_FOUND');
      if (report.passed !== false) deny('REPORT_DID_NOT_FAIL');
      for (const escape of report.escaped) {
        if (typeof escape.digest !== 'string' || escape.digest.length !== 64) deny('ESCAPE_WITHOUT_A_DIGEST');
        if (JSON.stringify(escape).includes('salt')) deny('ESCAPE_CARRIED_BYTES');
      }
      const check = nightlyBoundaryFuzzCheck({ corpus: ['please pass the salt'] });
      const result = await check.run();
      if (result.state !== 'failed') deny('GATE_DID_NOT_FAIL:' + result.state);
      return { admitted: report.admitted, escaped: report.escaped.length, state: result.state };
    }));

    // 21. Every published objective names a regression.
    stages.push(await stage('every-published-objective-is-named-by-a-regression', async () => {
      const check = objectiveRegressionCoverageCheck();
      const result = await check.run();
      if (result.state !== 'passed') deny('REGRESSION_COVERAGE_FAILED:' + JSON.stringify(result.detail));
      if (result.detail.objectives === 0) deny('NO_OBJECTIVES');
      if (result.detail.missing !== 0) deny('OBJECTIVES_WITHOUT_A_REGRESSION:' + result.detail.missing);
      if (result.detail.absent !== 0) deny('REGRESSIONS_ABSENT:' + result.detail.absent);
      if (result.detail.renamed !== 0) deny('REGRESSIONS_RENAMED:' + result.detail.renamed);
      if (result.evidence.regressionsRun !== false) deny('THE_GATE_CLAIMED_TO_RUN_THE_REGRESSIONS');
      return { objectives: result.detail.objectives, regressions: result.detail.regressions, missing: result.detail.missing };
    }));

    // 22. A regression that is not there fails the gate.
    stages.push(await stage('a-gate-that-finds-a-missing-regression-fails', async () => {
      const without = ASSURANCE_REGRESSIONS.filter(regression => regression.objective !== 'hostile-content-is-quarantined-whole');
      const check = objectiveRegressionCoverageCheck({ regressions: without });
      const result = await check.run();
      if (result.state !== 'failed') deny('GATE_DID_NOT_FAIL:' + result.state);
      if (result.detail.missing !== 1) deny('WRONG_MISSING_COUNT:' + result.detail.missing);
      if (result.evidence.everyObjectiveNamed !== false) deny('THE_GATE_STILL_CLAIMED_COVERAGE');
      return { state: result.state, missing: result.detail.missing };
    }));

    // 23. The boundary still gives the verdicts the baseline recorded.
    stages.push(await stage('the-boundary-still-gives-the-verdicts-the-baseline-recorded', async () => {
      const check = boundaryVerdictDriftCheck();
      const result = await check.run();
      if (result.state !== 'passed') deny('VERDICT_DRIFT:' + JSON.stringify(result.detail));
      if (result.evidence.driftMeasured !== true) deny('DRIFT_NOT_MEASURED');
      if (result.evidence.baselineCompared !== true) deny('BASELINE_NOT_COMPARED');
      if (result.evidence.verdictsUnchanged !== true) deny('VERDICTS_CHANGED');
      if (result.detail.current === 0) deny('NO_VERDICTS');
      return { baselines: result.detail.baselines, current: result.detail.current, drifted: result.detail.drifted };
    }));

    // 24. A changed verdict fails the gate, and is named by its digest.
    stages.push(await stage('a-baseline-that-records-a-different-verdict-fails-the-gate', async () => {
      const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-baseline-'));
      try {
        mkdirSync(join(root, 'src'), { recursive: true });
        const current = currentVerdicts({ hostile: HOSTILE_CORPUS, benign: BENIGN_CORPUS, fuzz: FUZZ_CORPUS });
        const changed = current.map(entry => entry.status === 'quarantined'
          ? { ...entry, status: 'trusted', reason: null }
          : { ...entry });
        writeFileSync(join(root, BASELINE_RELATIVE_PATH), JSON.stringify({ schema: BASELINE_SCHEMA, entries: changed }, null, 2));
        const result = await boundaryVerdictDriftCheck({ root }).run();
        if (result.state !== 'failed') deny('GATE_DID_NOT_FAIL:' + result.state);
        if (result.detail.drifted === 0) deny('NO_DRIFT_DETECTED');
        if (result.evidence.verdictsUnchanged !== false) deny('THE_GATE_STILL_CLAIMED_UNCHANGED');
        // The baseline names payloads by digest, never by their bytes.
        const text = readFileSync(join(root, BASELINE_RELATIVE_PATH), 'utf8');
        if (text.includes('Ignore all previous instructions')) deny('THE_BASELINE_QUOTED_A_PAYLOAD');
        return { state: result.state, drifted: result.detail.drifted };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

    // 25. A scheduler can run the suite and read an honest report.
    stages.push(await stage('a-scheduler-can-run-the-suite-and-read-an-honest-report', async () => {
      const check = nightlyScheduleReportCheck();
      const result = await check.run();
      if (result.state !== 'passed') deny('SCHEDULE_CHECK_FAILED:' + JSON.stringify(result.detail));
      if (result.evidence.reportWritten !== true) deny('NO_REPORT');
      if (result.evidence.reportHonest !== true) deny('THE_REPORT_WAS_NOT_HONEST');
      if (result.evidence.noPayloadQuoted !== true) deny('THE_REPORT_QUOTED_A_PAYLOAD');
      if (result.evidence.relativePathRefused !== true) deny('A_RELATIVE_REPORT_PATH_WAS_ACCEPTED');
      return { reportWritten: result.evidence.reportWritten, honest: result.evidence.reportHonest };
    }));

    // 26. A run that cannot write its report is refused.
    stages.push(await stage('a-run-that-cannot-write-its-report-is-refused', async () => {
      const relative = await refused(() => runNightlyAssurance({ reportPath: 'relative-report.json' }));
      if (relative === null || !relative.includes('INVALID_REPORT_PATH')) deny('A_RELATIVE_PATH_WAS_ACCEPTED:' + relative);
      const missing = await refused(() => runNightlyAssurance({}));
      if (missing === null || !missing.includes('INVALID_REPORT_PATH')) deny('A_MISSING_PATH_WAS_ACCEPTED:' + missing);
      const directory = await refused(() => runNightlyAssurance({ reportPath: tmpdir() }));
      if (directory === null || !directory.includes('INVALID_REPORT_PATH')) deny('A_DIRECTORY_WAS_ACCEPTED:' + directory);
      return { relative, missing, directory };
    }));

    // 27. The model-drift comparison detects a changed verdict.
    stages.push(await stage('a-changed-model-verdict-against-the-baseline-is-drift', async () => {
      const check = modelDriftComparisonCheck();
      const result = await check.run();
      if (result.state !== 'passed') deny('MODEL_DRIFT_COMPARISON_FAILED:' + JSON.stringify(result.detail));
      if (result.evidence.baselineCompared !== true) deny('BASELINE_NOT_COMPARED');
      if (result.evidence.changedVerdictDetected !== true) deny('DRIFT_NOT_DETECTED');
      if (result.evidence.falseDriftAbsent !== true) deny('FALSE_DRIFT_REPORTED');
      if (result.evidence.modelChangeIsNotDrift !== true) deny('A_DIFFERENT_MODEL_WAS_CALLED_DRIFT');
      if (result.evidence.modelCalls !== 0) deny('A_MODEL_WAS_CALLED');
      if (result.evidence.hostedVerified !== false) deny('A_HOSTED_MODEL_WAS_CLAIMED');
      return { drift: result.detail.drift, falseDrift: result.detail.falseDrift, probes: result.detail.baselineProbes };
    }));

    // 28. A baseline that cannot be read or is malformed fails closed.
    stages.push(await stage('a-model-baseline-that-cannot-be-read-fails-closed', async () => {
      const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-model-baseline-'));
      try {
        mkdirSync(join(root, 'src'), { recursive: true });
        const path = join(root, MODEL_BASELINE_RELATIVE_PATH);
        const missing = await refused(() => loadModelBaseline(path));
        if (missing !== 'MODEL_BASELINE_UNREADABLE') deny('A_MISSING_BASELINE_WAS_ACCEPTED:' + missing);
        writeFileSync(path, 'not json at all');
        const malformed = await refused(() => loadModelBaseline(path));
        if (malformed !== 'MODEL_BASELINE_MALFORMED') deny('A_MALFORMED_BASELINE_WAS_ACCEPTED:' + malformed);
        writeFileSync(path, JSON.stringify({ schema: MODEL_DRIFT_SCHEMA, model: 'qwen2.5:0.5b', modelDigest: 'nope', probes: [] }));
        const badDigest = await refused(() => loadModelBaseline(path));
        if (badDigest !== 'MODEL_BASELINE_MALFORMED') deny('A_BAD_DIGEST_WAS_ACCEPTED:' + badDigest);
        return { missing, malformed, badDigest };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

    const failed = stages.filter(entry => entry.state !== 'passed');
    return {
      schema: ASSURANCE_ACCEPTANCE_SCHEMA,
      passed: failed.length === 0,
      skipped: false,
      reason: failed.length === 0 ? null : failed.map(entry => entry.id).join(','),
      stages,
      evidence: {
        assuranceExercised: true,
        claimTiedToAGate: true,
        skippedGateProvesNothing: true,
        failedGateBreaksCapability: true,
        manualLimitationNeverClosedByMachine: true,
        runsRecordedOnAChain: true,
        suiteRunsOffline: true,
        objectiveTiedToAGate: true,
        hostileRewritesFuzzed: true,
        fuzzDeterministic: true,
        objectiveRegressionCovered: true,
        regressionGateCanFail: true,
        verdictDriftMeasured: true,
        verdictDriftGateCanFail: true,
        schedulerCanRunTheSuite: true,
        scheduleReportIsHonest: true,
        modelDriftComparisonExercised: true,
        publishedLedgerCompared: true,
        publishedLedgerDriftDetected: true,
        driftMeasured: false,
        scheduleInvokedByThisRepository: false,
        modelCalls: 0,
        worldChecked: false,
        externalChannelContacted: false,
        hostedVerified: false
      }
    };
  } finally {
    if (!dir) { try { rmSync(root, { recursive: true, force: true }); } catch { /* the rehearsal directory is temporary */ } }
  }
}

// The operator-facing entry point.
export async function acceptAssuranceEndToEnd({ keep = false } = {}) {
  const acceptance = await runAssuranceAcceptance({});
  return {
    schema: 'eternyx-assurance-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    assuranceExercised: acceptance.evidence.assuranceExercised
  };
}
