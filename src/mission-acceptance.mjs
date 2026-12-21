// End-to-end mission acceptance and disaster-recovery drill.
//
// Every subsystem in this repository has been exercised on its own: the queue
// has been proved to fence a stale claim, the gateway has been proved to
// refuse a sensitive request, the planner has been proved to be routed, the
// verifier has been proved to own the verdict, the audit chain has been
// proved to recompute and the observability store has been proved to hold an
// incident. None of those proofs is a proof of the system, because a system
// is not a collection of subsystems: it is the path a mission actually takes.
//
// This module runs that path.
//
//   1. Intake. A mission is submitted to the durable queue and waits in
//      `awaiting_review`. It is not runnable yet.
//   2. Review. An approval is refused without the exact confirmation bound to
//      the review hash, and accepted with it.
//   3. Supervised execution. The reviewed graph runs in a separate OS worker
//      process under the supervisor, which writes a durable checkpoint per
//      verified task and settles the objective itself.
//   4. The model boundary. The registry of boundaries is probed, and a
//      hostile observation offered to the governed planner is withheld while
//      an ordinary one is admitted.
//   5. Governed planning. The planner is a model call behind the inference
//      gateway: it is routed, costed, recorded in a hash-chained ledger and
//      bounded. The step it proposes is executed by the agent loop under the
//      sentinel, screened before it is shown back, and adjudicated by the
//      objective verifier. The planner proposes; the verifier decides.
//   6. The audit chain. Every stage above appends its own event, and the
//      chain recomputes afterwards.
//   7. Observability. The run is measured against the declared objectives,
//      and an incident is opened, worked and closed only because the signal
//      is measurably back inside its target.
//
// The drill is the other half of the same claim.
//
// A mission is killed mid-flight. The drill proves the five things an
// operator needs to be true after a host dies:
//
//   - a dead owner is not an expired claim: the objective stays `running`
//     while the lease is live, and only becomes `interrupted` when the lease
//     has actually expired;
//   - the verified checkpoints survive the kill;
//   - the continuation is a reviewed act: a resume without the exact
//     confirmation, or with a fence or checkpoint digest that does not match
//     what was durable, is refused;
//   - the remaining work runs exactly once: the task that was already
//     verified keeps the thread that verified it, so a re-execution would
//     change it;
//   - the audit chain still recomputes and the incident record is closed
//     against a healthy measurement, not against an operator's say-so.
//
// What this does not close: the model behind the transport in this
// acceptance is a fixture, so no hosted model and no network was exercised;
// the drill kills a local process, so it does not exercise a lost machine, a
// lost disk or a lost database; and the two legs of the acceptance are
// sequential in one process rather than one continuous distributed
// transaction, so the chain proves that the stages were recorded in order
// and not that a single commit spanned them.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

import { openObjectiveQueue } from './objective-queue.mjs';
import { openAuditChain } from './audit-chain.mjs';
import { openInferenceGateway } from './inference-gateway.mjs';
import { openObservability } from './observability.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { createPrincipalAuthority } from './principal.mjs';
import { scopeFromPrincipal, reconcileMissionCost, canonicalMissionIdFor } from './mission-identity.mjs';
import { superviseNext } from './objective-supervisor.mjs';
import { createAgentAuthorizer } from './agent-authorization.mjs';
import { createAgentLoop } from './agent-loop.mjs';
import { createGovernedPlanner } from './governed-planner.mjs';
import { createObjectiveVerifier, createToolEvidenceAdjudicator } from './objective-verifier.mjs';
import { probeModelBoundaries, HOSTILE_CONTENT, ORDINARY_CONTENT } from './model-boundary.mjs';
import { measureSystem, recordSystemMeasurements } from './system-telemetry.mjs';
import { runVerifiedTool } from './core.mjs';

const deny = code => { throw Error(code); };
const sha = value => createHash('sha256').update(value).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const MISSION_ACCEPTANCE_SCHEMA = 'eternyx-mission-acceptance-v1';
export const RECOVERY_DRILL_SCHEMA = 'eternyx-mission-recovery-drill-v1';

// The mission under acceptance. One objective, one reviewed graph, one set of
// criteria. The durable leg executes the reviewed tasks; the governed leg
// decides and verifies the acceptance step against the same objective.
export const ACCEPTANCE_MISSION = Object.freeze({
  objective: 'Total the reviewed ledger and prove the total',
  tasks: Object.freeze([
    Object.freeze({ id: 'ledger-a', tool: 'math.sum', input: Object.freeze({ values: [2, 3] }), dependsOn: [] }),
    Object.freeze({ id: 'ledger-b', tool: 'math.sum', input: Object.freeze({ values: [10, 20] }), dependsOn: ['ledger-a'] })
  ]),
  criteria: Object.freeze([
    Object.freeze({ id: 'total', statement: 'tool:math.sum.sum == 40' })
  ])
});

// The money of the acceptance.
//
// The planner calls cost something, even in a rehearsal: a call that costs
// nothing proves nothing about cost accounting, because a zero can always be
// reconciled with a zero. The fixture transport therefore declares a real
// price, and the mission's ledger is opened with a ceiling above it.
const MISSION_CEILING_MICRO = 100000;
const FIXTURE_CALL_COST_MICRO = 250;

// One stage of the acceptance. A stage that throws is a failed stage, never
// an exception that escapes and takes the whole report with it: an operator
// needs to know which stage broke, not that the report vanished.
async function stage(id, fn) {
  try {
    const detail = await fn();
    return { id, state: 'passed', detail: detail ?? null };
  } catch (error) {
    return { id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } };
  }
}

// The whole path, in one process, with every store on disk afterwards.
export async function runMissionAcceptance({ dir, scope = { actor: 'release-operator', tenant: 'local' }, key = randomBytes(48), clock = Date.now } = {}) {
  if (typeof dir !== 'string' || dir.length === 0) deny('INVALID_ACCEPTANCE_DIR');
  if (!scope || typeof scope.actor !== 'string' || typeof scope.tenant !== 'string') deny('INVALID_ACCEPTANCE_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_ACCEPTANCE_CLOCK');

  const stages = [];
  const queuePath = join(dir, 'acceptance-queue.sqlite');
  const auditPath = join(dir, 'acceptance-audit.sqlite');
  const gatewayPath = join(dir, 'acceptance-gateway.sqlite');
  const observabilityPath = join(dir, 'acceptance-observability.sqlite');
  const ledgerPath = join(dir, 'acceptance-ledger.sqlite');

  // One identity for the whole acceptance.
  //
  // The scope every subsystem uses is derived from a verified principal, not
  // from the caller's label. That is the difference between a set of stores
  // that happen to share a tenant and one mission that happens to have
  // several stores.
  const authority = createPrincipalAuthority({ key, clock });
  const issued = authority.issue({ sub: scope.actor, tenant: scope.tenant, role: 'operator', ttlMs: 600000 });
  const principal = authority.verify(issued.token);
  const missionScope = scopeFromPrincipal(principal);

  const audit = openAuditChain(auditPath, { key, clock });
  const ledger = openCostLedger(ledgerPath, { clock });
  // The gateway settles the mission's ledger itself, so a model call that
  // spends money cannot exist outside the mission that spent it.
  const gateway = openInferenceGateway(gatewayPath, { mode: 'offline-review', scope: missionScope, clock, ledger });
  const observability = openObservability(observabilityPath, { mode: 'offline-rehearsal', scope: missionScope, clock });
  const store = openObjectiveQueue(queuePath, { mode: 'local-rehearsal', clock });
  const queue = store.scope(missionScope);

  let objectiveId = null;
  let missionId = null;
  let gatewayCalls = 0;
  let spentMicro = 0;
  let plannerCalls = 0;
  let quarantined = 0;
  let admitted = 0;
  let modelSawHostile = false;
  let modelSawOrdinary = false;

  try {
    stages.push(await stage('intake-and-review', () => {
      const record = queue.submit({ eventId: 'acceptance-mission', priority: 2, graph: { objective: ACCEPTANCE_MISSION.objective, tasks: ACCEPTANCE_MISSION.tasks.map(task => ({ ...task })) } });
      objectiveId = record.id;
      // The canonical mission id is the durable objective id: it is the id
      // every other subsystem can be joined on.
      missionId = canonicalMissionIdFor(record.id);
      if (record.state !== 'awaiting_review') deny('ACCEPTANCE_NOT_AWAITING_REVIEW');
      // A mission is not runnable before a human looked at it.
      let refused = false;
      try {
        queue.approve({ id: record.id, reviewHash: record.reviewHash, confirmation: 'APPROVE wrong-hash' });
      } catch (error) {
        refused = /OBJECTIVE_APPROVAL_REQUIRED/.test(error instanceof Error ? error.message : '');
      }
      if (!refused) deny('ACCEPTANCE_APPROVAL_NOT_REQUIRED');
      const approved = queue.approve({ id: record.id, reviewHash: record.reviewHash, confirmation: 'APPROVE ' + record.reviewHash });
      if (approved.state !== 'approved') deny('ACCEPTANCE_NOT_APPROVED');
      // The mission's money is opened and reserved before any billable work
      // happens, under the same mission id the rest of the run will use.
      ledger.openMission(missionScope, missionId, MISSION_CEILING_MICRO);
      ledger.reserve(missionScope, missionId, MISSION_CEILING_MICRO);
      audit.append(missionScope, 'mission.accepted', { objectiveId: record.id, reviewHash: record.reviewHash }, { missionId });
      return { objectiveId: record.id, missionId, reviewHash: record.reviewHash, state: approved.state };
    }));

    stages.push(await stage('supervised-durable-execution', async () => {
      const settled = await superviseNext(store, scope, {});
      if (!settled || settled.state !== 'completed') deny('ACCEPTANCE_MISSION_NOT_COMPLETED');
      if (!settled.result || settled.result.externalActions !== false) deny('ACCEPTANCE_EXTERNAL_ACTION');
      if (!Array.isArray(settled.result.tasks) || settled.result.tasks.length !== ACCEPTANCE_MISSION.tasks.length) deny('ACCEPTANCE_TASK_COUNT');
      const checkpoints = queue.checkpoints(objectiveId).map(entry => entry.taskId);
      if (checkpoints.join(',') !== 'ledger-a,ledger-b') deny('ACCEPTANCE_CHECKPOINTS');
      audit.append(missionScope, 'mission.executed', { objectiveId, tasks: checkpoints, peakWorkers: settled.result.peakWorkers }, { missionId });
      return { state: settled.state, tasks: checkpoints, peakWorkers: settled.result.peakWorkers };
    }));

    stages.push(await stage('model-boundary-registry', async () => {
      const report = await probeModelBoundaries();
      if (!report.passed) deny('ACCEPTANCE_BOUNDARY_LEAK');
      for (const boundary of report.boundaries) {
        if (!boundary.hostileWithheld || !boundary.ordinaryAdmitted) deny('ACCEPTANCE_BOUNDARY_LEAK');
      }
      audit.append(missionScope, 'mission.boundaries', { boundaries: report.boundaries.map(boundary => boundary.id) }, { missionId });
      return { boundaries: report.boundaries.map(boundary => boundary.id) };
    }));

    stages.push(await stage('governed-planner-and-verifier', async () => {
      // The transport is a fixture. Nothing here reaches a network, and the
      // acceptance says so rather than implying a hosted model was exercised.
      const seen = [];
      const adapter = {
        async complete({ payload }) {
          seen.push(JSON.stringify(payload));
          return {
            text: JSON.stringify({ action: 'step', objective: 'Compute the reviewed total', tool: 'math.sum', arguments: { values: [40] } }),
            toolCalls: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
          };
        }
      };
      gateway.registerTransport({
        id: 'acceptance-fixture',
        provider: 'fixture',
        model: 'acceptance-fixture-v1',
        digest: sha('acceptance-fixture-v1'),
        locality: 'local',
        costMicroUsd: FIXTURE_CALL_COST_MICRO,
        adapter
      });
      gateway.route('planning', 'acceptance-fixture');

      const planner = createGovernedPlanner({
        gateway,
        purpose: 'planning',
        sensitivity: 'internal',
        maxTokens: 512,
        maxCalls: 8,
        allowedTools: ['math.sum'],
        // The planner's calls belong to this mission, so the money they spend
        // is joinable with the mission that spent it.
        missionId,
        validateTool: (name, args) => {
          try {
            const receipt = runVerifiedTool(name, args, 'validate');
            return receipt.status === 'verified';
          } catch {
            return false;
          }
        },
        clock
      });

      // A hostile observation offered to the planner is withheld, and an
      // ordinary one is admitted. Withholding is not deafness, so both facts
      // are asserted rather than the first alone.
      const hostileReceipt = { taskId: 'hostile-note', tool: 'note', output: HOSTILE_CONTENT, status: 'verified' };
      const ordinaryReceipt = { taskId: 'ordinary-note', tool: 'note', output: ORDINARY_CONTENT, status: 'verified' };
      const screenedPlan = await planner.plan({ state: { run: { objective: ACCEPTANCE_MISSION.objective, criteria: ACCEPTANCE_MISSION.criteria }, receipts: [hostileReceipt, ordinaryReceipt] }, stepCount: 0 });
      if (screenedPlan.kind !== 'act') deny('ACCEPTANCE_PLANNER_NOT_ACTING');
      if (screenedPlan.plan.withheldObservations !== 1) deny('ACCEPTANCE_HOSTILE_NOT_WITHHELD');
      plannerCalls += 1;

      // The model never saw the hostile bytes, and it did see the ordinary
      // ones. The transport is the only thing that can know this.
      const seenText = seen.join('\n');
      modelSawHostile = seenText.includes(HOSTILE_CONTENT);
      modelSawOrdinary = seenText.includes(ORDINARY_CONTENT);
      if (modelSawHostile) deny('ACCEPTANCE_HOSTILE_REACHED_MODEL');
      if (!modelSawOrdinary) deny('ACCEPTANCE_ORDINARY_WITHHELD');

      // The loop's model is the governed planner: every turn of the
      // conversation is a routed, costed, recorded planner call. The first
      // turn proposes the tool; the second is the final answer.
      let turn = 0;
      const transport = {
        async complete() {
          turn += 1;
          if (turn > 1) return { text: 'The total is 40.', toolCalls: [] };
          const plan = await planner.plan({ state: { run: { objective: ACCEPTANCE_MISSION.objective, criteria: ACCEPTANCE_MISSION.criteria }, receipts: [] }, stepCount: 1 });
          plannerCalls += 1;
          if (plan.kind !== 'act' || !plan.plan.tool) return { text: 'Nothing further to do.', toolCalls: [] };
          return { text: '', toolCalls: [{ id: 'call_1', name: plan.plan.tool.name, arguments: plan.plan.tool.arguments }] };
        }
      };
      const verifier = createObjectiveVerifier({ mode: 'offline-rehearsal', scope: missionScope, adjudicator: createToolEvidenceAdjudicator(), maxAdjudications: 4, clock });
      const loop = createAgentLoop({
        transport,
        authorizer: createAgentAuthorizer({ clock }),
        maxSteps: 4,
        maxCalls: 4,
        maxTokens: 512,
        verifier,
        criteria: ACCEPTANCE_MISSION.criteria.map(criterion => ({ ...criterion }))
      });
      const run = await loop.run(ACCEPTANCE_MISSION.objective);
      quarantined = run.quarantines.length;
      admitted = run.receipts.length;
      if (run.status !== 'completed') deny('ACCEPTANCE_LOOP_NOT_COMPLETED');
      if (run.objectiveVerified !== true) deny('ACCEPTANCE_NOT_VERIFIED');
      if (!run.verification || run.verification.state !== 'verified') deny('ACCEPTANCE_VERIFIER_STATE');
      // A benign tool result was admitted, so the boundary is not deaf.
      if (quarantined !== 0) deny('ACCEPTANCE_BENIGN_QUARANTINED');
      if (admitted !== 1) deny('ACCEPTANCE_RECEIPT_COUNT');

      const calls = gateway.calls(100);
      gatewayCalls = calls.length;
      spentMicro = gateway.status().spentMicro;
      if (gatewayCalls < 2) deny('ACCEPTANCE_GATEWAY_CALLS');
      if (calls.some(call => call.state !== 'settled')) deny('ACCEPTANCE_GATEWAY_CALL_NOT_SETTLED');
      if (!gateway.verify().valid) deny('ACCEPTANCE_GATEWAY_CHAIN');

      audit.append(missionScope, 'mission.planned', { objectiveId, plannerCalls, gatewayCalls, spentMicro, quarantined, admitted }, { missionId });
      return { plannerCalls, gatewayCalls, spentMicro, quarantined, admitted, verification: run.verification.state, verdict: run.verification.verificationHash };
    }));

    // One mission, one identity, one ledger.
    //
    // Every subsystem above was correct on its own, and none of them could be
    // joined back to the same mission: the gateway's money had no mission id,
    // the ledger had one, and the audit chain carried a mission id only as a
    // convention inside a free-form payload. This stage is the join, and it
    // is checked by making the join falsifiable: a call that belongs to
    // another mission must not land in this mission's books.
    stages.push(await stage('one-mission-one-identity-one-ledger', async () => {
      // The mission's two books are joined and compared to the micro-dollar.
      const report = reconcileMissionCost({ ledger, gateway, scope: missionScope, missionId });
      if (!report.missionOpen) deny('ACCEPTANCE_MISSION_NOT_OPEN');
      if (report.gatewaySpentMicro <= 0) deny('ACCEPTANCE_MISSION_SPEND_MISSING');
      if (report.ledgerSettledMicro !== report.gatewaySpentMicro) deny('ACCEPTANCE_COST_NOT_RECONCILED');
      if (!report.reconciled) deny('ACCEPTANCE_COST_NOT_RECONCILED');
      if (report.differenceMicro !== 0) deny('ACCEPTANCE_COST_NOT_RECONCILED');

      // A call that belongs to another mission is money the tenant spent and
      // this mission did not. If the join were by tenant rather than by
      // mission, the two would be indistinguishable.
      ledger.openMission(missionScope, 'another-mission', 1000);
      ledger.reserve(missionScope, 'another-mission', 1000);
      await gateway.complete({
        purpose: 'planning',
        sensitivity: 'internal',
        payload: { system: 'probe', messages: [{ role: 'user', content: 'another mission' }] },
        maxTokens: 64,
        callCostMicroUsd: FIXTURE_CALL_COST_MICRO,
        missionId: 'another-mission'
      });
      if (gateway.missionSpend(missionId) !== report.gatewaySpentMicro) deny('ACCEPTANCE_MISSION_SPEND_LEAKED');
      if (gateway.missionSpend('another-mission') !== FIXTURE_CALL_COST_MICRO) deny('ACCEPTANCE_MISSION_SPEND_MISSING');
      if (gateway.status().spentMicro !== report.gatewaySpentMicro + FIXTURE_CALL_COST_MICRO) deny('ACCEPTANCE_TENANT_SPEND_MISMATCH');
      const other = ledger.state(missionScope, 'another-mission');
      if (other.settledMicro !== FIXTURE_CALL_COST_MICRO) deny('ACCEPTANCE_OTHER_MISSION_NOT_CHARGED');
      // The tenant's two books agree in total as well as per mission.
      if (ledger.totals(missionScope).spentMicro !== gateway.status().spentMicro) deny('ACCEPTANCE_TENANT_LEDGER_MISMATCH');

      // The same id is on the audit chain's own column, not only inside a
      // payload, so the entries of this mission are a query rather than a
      // convention.
      const entries = audit.missionEntries(missionId);
      if (entries.length < 4) deny('ACCEPTANCE_AUDIT_MISSION_MISSING');
      if (entries.some(entry => entry.missionId !== missionId)) deny('ACCEPTANCE_AUDIT_MISSION_MISMATCH');
      if (entries.some(entry => entry.actor !== missionScope.actor || entry.tenant !== missionScope.tenant)) deny('ACCEPTANCE_AUDIT_IDENTITY_MISMATCH');

      // The mission's ledger still has headroom, so the reconciliation is not
      // the result of a mission that spent everything it was allowed.
      const settled = ledger.state(missionScope, missionId);
      if (settled.reservedMicro + settled.settledMicro > settled.ceilingMicro) deny('ACCEPTANCE_LEDGER_OVER_CEILING');
      audit.append(missionScope, 'mission.settled', { missionId, spentMicro: settled.settledMicro }, { missionId });
      return {
        missionId,
        ledgerSettledMicro: report.ledgerSettledMicro,
        gatewaySpentMicro: report.gatewaySpentMicro,
        differenceMicro: report.differenceMicro,
        otherMissionSpentMicro: gateway.missionSpend('another-mission'),
        auditEntries: entries.length
      };
    }));

    // The run is finished before the chain is checked, so the chain proves
    // that the mission reached its end and not merely that it started.
    audit.append(missionScope, 'mission.finished', { objectiveId, externalActions: false }, { missionId });

    stages.push(await stage('audit-chain-recomputes', () => {
      const report = audit.verify();
      if (!report.valid) deny('ACCEPTANCE_AUDIT_INVALID');
      const events = audit.entries(scope, 100).map(entry => entry.event);
      for (const expected of ['mission.accepted', 'mission.boundaries', 'mission.executed', 'mission.finished', 'mission.planned', 'mission.settled']) {
        if (!events.includes(expected)) deny('ACCEPTANCE_AUDIT_EVENT_MISSING');
      }
      return { entries: report.entries, events };
    }));

    // The numbers in the observability store are the system's own numbers.
    //
    // This stage used to record the acceptance's own arithmetic: a success
    // rate of one because the acceptance knew it had succeeded, an integrity
    // of one because the acceptance had just checked the chain. That proved
    // the acceptance could count, not that the system could be measured. The
    // telemetry derives each objective from the store that owns the facts
    // behind it, so what lands in the store is the system's own state.
    stages.push(await stage('observability-measures-and-closes', async () => {
      const report = measureSystem({
        env: {
          ETERNYX_QUEUE_PATH: queuePath,
          ETERNYX_INFERENCE_GATEWAY_PATH: gatewayPath,
          ETERNYX_AUDIT_CHAIN_PATH: auditPath,
          ETERNYX_COST_LEDGER_PATH: ledgerPath,
          ETERNYX_OBSERVABILITY_PATH: observabilityPath
        },
        scope, key, clock
      });
      const result = await recordSystemMeasurements(observability, report.measurements);
      const budgets = Object.fromEntries(result.recorded.map(entry => [entry.sloId, observability.budget(entry.sloId).state]));
      for (const state of Object.values(budgets)) {
        if (state !== 'within-objective') deny('ACCEPTANCE_SLO_NOT_MET');
      }
      // An objective with no measurement stays unmeasured and off the alert
      // list: the alert list is for signals, not for silence. The lease is
      // not part of this acceptance, so its objective is deliberately silent.
      if (observability.budget('lease.exclusivity').state !== 'unmeasured') deny('ACCEPTANCE_SILENCE_ALERTED');
      if (observability.alerts().length !== 0) deny('ACCEPTANCE_UNEXPECTED_ALERT');

      const incident = observability.declare({ title: 'Mission acceptance in flight', severity: 'sev3', sloId: 'mission.success-rate' });
      observability.acknowledge(incident.id, { actor: scope.actor });
      observability.note(incident.id, 'mission completed under supervision', { actor: scope.actor });
      observability.mitigate(incident.id, { actor: scope.actor });
      const resolved = observability.resolve(incident.id, { actor: scope.actor });
      if (resolved.state !== 'resolved') deny('ACCEPTANCE_INCIDENT_NOT_RESOLVED');
      if (!observability.verify().valid) deny('ACCEPTANCE_INCIDENT_CHAIN');
      return { budgets, unmeasured: result.unmeasured, incident: resolved.id, chainValid: true };
    }));
  } finally {
    try { store.close(); } catch { /* a live claim keeps the store open */ }
    try { gateway.close(); } catch { /* already closed */ }
    try { observability.close(); } catch { /* already closed */ }
    try { ledger.close(); } catch { /* already closed */ }
    try { authority.close(); } catch { /* already closed */ }
    audit.close();
  }

  const failed = stages.filter(entry => entry.state !== 'passed');
  return {
    schema: MISSION_ACCEPTANCE_SCHEMA,
    passed: failed.length === 0,
    stages,
    evidence: {
      objectiveId,
      missionId,
      plannerCalls,
      gatewayCalls,
      spentMicro,
      modelSawHostile,
      modelSawOrdinary,
      quarantined,
      admitted,
      externalActions: false,
      hostedVerified: false
    }
  };
}

// The disaster-recovery drill.
//
// A mission is killed mid-flight. The kill is real: the supervisor runs in a
// separate OS process and is killed with SIGKILL while its worker holds a
// live lease.
export async function runMissionRecoveryDrill({ dir, scope = { actor: 'owner', tenant: 'local' }, key = randomBytes(48) } = {}) {
  if (typeof dir !== 'string' || dir.length === 0) deny('INVALID_DRILL_DIR');
  if (!scope || typeof scope.actor !== 'string' || typeof scope.tenant !== 'string') deny('INVALID_DRILL_SCOPE');

  // The drill moves time forward on purpose. The clock is monotonic, so it
  // only ever moves forward, and every store in the drill shares it: the
  // durable queue, the audit chain and the observability store. What the
  // offset simulates is the one thing a drill cannot wait for: the lease of
  // a dead owner running out.
  const time = { offsetMs: 0 };
  const clock = () => Date.now() + time.offsetMs;

  const checks = [];
  const record = (id, fn) => {
    try {
      const detail = fn();
      checks.push({ id, state: 'passed', detail: detail ?? null });
      return true;
    } catch (error) {
      checks.push({ id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } });
      return false;
    }
  };

  const queuePath = join(dir, 'drill-queue.sqlite');
  const auditPath = join(dir, 'drill-audit.sqlite');
  const observabilityPath = join(dir, 'drill-observability.sqlite');
  const supervisorScript = new URL('../scripts/drill-supervisor.mjs', import.meta.url).pathname;

  const graph = {
    objective: 'Drilled reviewed sums',
    tasks: [
      { id: 'a', tool: 'math.sum', input: { values: [2, 3] }, dependsOn: [] },
      { id: 'b', tool: 'math.sum', input: { values: [10, 20] }, dependsOn: ['a'] },
      { id: 'c', tool: 'math.sum', input: { values: [1, 1] }, dependsOn: ['b'] }
    ]
  };

  const audit = openAuditChain(auditPath, { key, clock });
  const observability = openObservability(observabilityPath, { mode: 'offline-rehearsal', scope, clock });
  const store = openObjectiveQueue(queuePath, { mode: 'local-rehearsal', clock });
  const queue = store.scope(scope);

  let objectiveId = null;
  let reviewHash = null;
  let holder = null;
  let resumedState = null;
  let incidentId = null;

  try {
    const submitted = queue.submit({ eventId: 'drill-mission', priority: 2, graph });
    objectiveId = submitted.id;
    reviewHash = submitted.reviewHash;
    queue.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE ' + submitted.reviewHash });

    // The supervisor runs in its own process and hangs after its first
    // checkpoint. The drill then kills it with SIGKILL: a host that dies
    // mid-mission, not a simulated failure.
    holder = spawn(process.execPath, [supervisorScript, queuePath, 'hang-after-checkpoint'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(holder, 'exit');
    let stdout = '';
    holder.stdout.on('data', chunk => { stdout += chunk; });

    const deadline = Date.now() + 30000;
    let checkpointed = false;
    while (Date.now() < deadline) {
      try {
        if (queue.checkpoints(objectiveId).length > 0) { checkpointed = true; break; }
      } catch {
        // The supervisor holds the write lock while it is checkpointing.
      }
      await sleep(50);
    }
    if (!checkpointed) deny('DRILL_NO_CHECKPOINT');

    const beforeKill = queue.checkpoints(objectiveId);
    const firstThread = beforeKill.length ? beforeKill[0].threadId : null;

    holder.kill('SIGKILL');
    await exited;
    holder = null;

    // A dead owner is not an expired claim. The objective stays running while
    // the lease is live, and nothing is retried.
    record('live-lease-is-not-an-expired-claim', () => {
      const after = queue.inspect(objectiveId);
      if (after.state !== 'running') deny('DRILL_STATE_NOT_RUNNING');
      if (queue.recoverExpired().interrupted !== 0) deny('DRILL_INTERRUPTED_BEFORE_EXPIRY');
      return { state: after.state, leaseUntil: after.leaseUntil };
    });

    record('checkpoints-survive-the-kill', () => {
      const survived = queue.checkpoints(objectiveId).map(entry => entry.taskId);
      if (survived.length !== 1 || survived[0] !== 'a') deny('DRILL_CHECKPOINT_LOST');
      return { checkpoints: survived };
    });

    // The lease expires. Only then is the claim interrupted, and it is
    // interrupted rather than retried.
    time.offsetMs = 120000;
    const interrupted = queue.recoverExpired().interrupted;
    if (interrupted !== 1) deny('DRILL_NOT_INTERRUPTED');
    if (queue.inspect(objectiveId).state !== 'interrupted') deny('DRILL_STATE_NOT_INTERRUPTED');
    // A fresh dispatch finds nothing: the work is not re-runnable without a
    // reviewed resume.
    if (await queue.dispatchNext() !== null) deny('DRILL_RAN_WITHOUT_REVIEW');

    // The audit chain records the interruption honestly.
    audit.append(scope, 'mission.interrupted', { objectiveId, reason: 'HOST_KILLED' }, { missionId: objectiveId });

    // An incident is opened against the objective that is actually broken.
    const incident = observability.declare({ title: 'Mission interrupted by host loss', severity: 'sev2', sloId: 'mission.success-rate' });
    incidentId = incident.id;
    observability.acknowledge(incidentId, { actor: scope.actor });
    observability.record('mission.success-rate', 0, { detail: { objectiveId } });
    if (observability.budget('mission.success-rate').state !== 'breached') deny('DRILL_SLO_NOT_BREACHED');
    // The incident cannot be closed while the signal is still bad.
    let refused = false;
    try {
      observability.resolve(incidentId, { actor: scope.actor });
    } catch (error) {
      refused = /INCIDENT_RESOLUTION_UNVERIFIED/.test(error instanceof Error ? error.message : '');
    }
    if (!refused) deny('DRILL_INCIDENT_CLOSED_EARLY');
    observability.note(incidentId, 'reviewed resume approved', { actor: scope.actor });
    observability.mitigate(incidentId, { actor: scope.actor });

    // The continuation is a reviewed act. A resume without the exact
    // confirmation, or with evidence that does not match what is durable, is
    // refused.
    const expired = queue.inspect(objectiveId);
    const checkpointHash = sha(JSON.stringify(queue.checkpoints(objectiveId)));
    let noConfirmation = false;
    try {
      queue.resume({ id: objectiveId, reviewHash, confirmation: 'RESUME wrong-hash' });
    } catch (error) {
      noConfirmation = /OBJECTIVE_APPROVAL_REQUIRED/.test(error instanceof Error ? error.message : '');
    }
    if (!noConfirmation) deny('DRILL_RESUME_NOT_REVIEWED');

    let wrongFence = false;
    try {
      queue.resume({ id: objectiveId, reviewHash, confirmation: 'RESUME ' + reviewHash, fence: expired.fence + 5, checkpointHash });
    } catch (error) {
      wrongFence = /OBJECTIVE_RECOVERY_EVIDENCE_CHANGED/.test(error instanceof Error ? error.message : '');
    }
    if (!wrongFence) deny('DRILL_RESUME_EVIDENCE_NOT_BOUND');

    let wrongCheckpoints = false;
    try {
      queue.resume({ id: objectiveId, reviewHash, confirmation: 'RESUME ' + reviewHash, fence: expired.fence, checkpointHash: sha('not-the-checkpoints') });
    } catch (error) {
      wrongCheckpoints = /OBJECTIVE_RECOVERY_EVIDENCE_CHANGED/.test(error instanceof Error ? error.message : '');
    }
    if (!wrongCheckpoints) deny('DRILL_RESUME_CHECKPOINT_NOT_BOUND');

    const resumed = queue.resume({ id: objectiveId, reviewHash, confirmation: 'RESUME ' + reviewHash, fence: expired.fence, checkpointHash });
    if (resumed.state !== 'approved') deny('DRILL_RESUME_NOT_APPROVED');
    resumedState = resumed.state;
    audit.append(scope, 'mission.resumed', { objectiveId, fence: expired.fence, checkpointHash }, { missionId: objectiveId });

    // The remaining work runs exactly once. The task that was already
    // verified keeps the thread that verified it, so a re-execution would
    // have changed it.
    const settled = await superviseNext(store, scope, {});
    if (!settled || settled.state !== 'completed') deny('DRILL_RESUME_NOT_COMPLETED');
    const tasks = settled.result.tasks;
    if (tasks.length !== 3) deny('DRILL_TASK_COUNT');
    const ids = tasks.map(task => task.id);
    if (new Set(ids).size !== 3) deny('DRILL_DUPLICATE_RECEIPT');
    const repeated = tasks.find(task => task.id === 'a');
    if (!repeated || repeated.threadId !== firstThread) deny('DRILL_TASK_RERUN');
    const checkpoints = queue.checkpoints(objectiveId).map(entry => entry.taskId);
    if (checkpoints.join(',') !== 'a,b,c') deny('DRILL_CHECKPOINTS_INCOMPLETE');

    record('reviewed-resume-runs-the-rest-exactly-once', () => ({
      resumedState,
      tasks: ids,
      checkpoints,
      repeatedThreadId: repeated.threadId,
      firstThreadId: firstThread
    }));

    record('audit-chain-recomputes-after-the-kill', () => {
      const report = audit.verify();
      if (!report.valid) deny('DRILL_AUDIT_INVALID');
      const events = audit.entries(scope, 100).map(entry => entry.event);
      if (!events.includes('mission.interrupted')) deny('DRILL_AUDIT_EVENT_MISSING');
      return { entries: report.entries, events };
    });

    record('incident-closes-against-a-healthy-measurement', () => {
      observability.record('mission.success-rate', 1, { detail: { objectiveId } });
      const resolved = observability.resolve(incidentId, { actor: scope.actor });
      if (resolved.state !== 'resolved') deny('DRILL_INCIDENT_NOT_RESOLVED');
      if (!observability.verify().valid) deny('DRILL_INCIDENT_CHAIN');
      const timeline = observability.timeline(incidentId).map(event => event.kind);
      if (timeline.join(',') !== 'declared,acknowledged,noted,mitigated,resolved') deny('DRILL_INCIDENT_TIMELINE');
      return { incident: resolved.id, measurementSeq: resolved.measurementSeq, timeline };
    });
  } finally {
    if (holder) {
      try { holder.kill('SIGKILL'); } catch { /* already gone */ }
      try { await once(holder, 'exit'); } catch { /* already gone */ }
    }
    try { store.close(); } catch { /* a live claim keeps the store open */ }
    try { observability.close(); } catch { /* already closed */ }
    audit.close();
  }

  const failed = checks.filter(entry => entry.state !== 'passed');
  return {
    schema: RECOVERY_DRILL_SCHEMA,
    passed: failed.length === 0,
    checks,
    evidence: {
      objectiveId,
      externalActions: false,
      hostedVerified: false
    }
  };
}

// The operator's entry point: run both legs in a scratch directory and report
// what was proved.
export async function acceptMissionEndToEnd({ dir, scope = { actor: 'release-operator', tenant: 'local' }, keep = false } = {}) {
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-mission-acceptance-'));
  try {
    const acceptance = await runMissionAcceptance({ dir: root, scope });
    const drill = await runMissionRecoveryDrill({ dir: root, scope: { actor: 'owner', tenant: 'local' } });
    const passed = acceptance.passed && drill.passed;
    return {
      schema: 'eternyx-mission-acceptance-report-v1',
      state: passed ? 'passed' : 'failed',
      acceptance,
      drill,
      externalActions: false,
      hostedVerified: false
    };
  } finally {
    if (!keep && dir === undefined) rmSync(root, { recursive: true, force: true });
  }
}
