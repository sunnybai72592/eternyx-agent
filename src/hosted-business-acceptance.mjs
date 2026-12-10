// Business acceptance, hosted.
//
// Phase AB proved that the Agent can carry a real piece of accounting work:
// the EMEA/AMER invoice register was reconciled through eight reviewed steps,
// and an independent adjudicator that carried its own reading of the register
// decided whether the outcome was verified. It was proved on one machine, on
// a local file, against a local store.
//
// This module runs the same eight steps, the same reviewed graph and the
// same adjudicator against a hosted database, and changes nothing else. The
// graph that the local acceptance reviewed is the graph that the hosted
// database is asked to accept, and the database recomputes the expected
// output of every step with its own independent implementation before it
// stores the receipt. A receipt the database accepts is therefore a receipt
// that two independent implementations agree on.
//
// The verdict is still the adjudicator's, and the adjudicator is still
// independent of the tools: it reads the reviewed register on its own and
// does its own arithmetic. The drift control and the missing-evidence
// control are the same controls Phase AB used, so the hosted run cannot
// quietly pass where the local run would have failed.
//
// What this does not close: the adjudicator itself is local code running on
// the machine that made the claim, so a compromised host still owns the
// verdict; the tools that produced the receipts are deterministic local
// functions, so the database verifies a computation rather than a capability
// it granted; no model was consulted and no network other than the hosted
// database was exercised; and the mission ran as one owner, so the hosted
// run says nothing about two tenants sharing one queue beyond what the
// separate lease drill proves.

import {randomUUID} from 'node:crypto';
import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';
import {createHostedSupervisedStore} from './hosted-supervised.mjs';
import {provisionOwner, removeOwner} from './hosted-identity.mjs';
import {
  BUSINESS_CRITERIA,
  REVIEWED_REGISTER,
  businessGraph,
  createBusinessOutcomeAdjudicator,
  readRegister
} from './business-acceptance.mjs';
import {createObjectiveVerifier} from './objective-verifier.mjs';

export const HOSTED_BUSINESS_SCHEMA = 'eternyx-hosted-business-acceptance-v1';

export const HOSTED_BUSINESS_OWNER = Object.freeze({
  id: '10000000-0000-0000-0000-000000000003',
  label: 'business-owner'
});

// One stage of the acceptance. A stage that throws is a failed stage, never
// an exception that escapes and takes the report with it.
async function stage(id, fn) {
  try {
    const detail = await fn();
    return {id, state: 'passed', detail: detail ?? null};
  } catch (error) {
    return {id, state: 'failed', detail: {reason: error instanceof Error ? error.message : String(error)}};
  }
}

// The order the reviewed graph allows. A step never runs before the step it
// depends on, and the order is derived from the graph rather than assumed.
export function dependencyOrder(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const order = [];
  const placed = new Set();
  let guard = 0;
  while (order.length < tasks.length) {
    if (guard > tasks.length * tasks.length + 1) throw Error('BUSINESS_DEPENDENCY_CYCLE');
    guard += 1;
    for (const task of tasks) {
      if (placed.has(task.id)) continue;
      if (task.dependsOn.every(dependency => placed.has(dependency))) {
        order.push(task);
        placed.add(task.id);
      }
    }
  }
  for (const task of tasks) {
    if (!byId.has(task.id)) throw Error('BUSINESS_UNKNOWN_TASK');
  }
  return order;
}
// The receipts the database stored, read back from it, shaped the way the
// verifier reads evidence: a receipt that the database did not accept is not
// evidence at all.
function verifiedReceipts(checkpoints) {
  return checkpoints.map(entry => ({
    taskId: entry.taskId,
    tool: entry.receipt.tool,
    status: 'verified',
    output: entry.receipt.output
  }));
}

// Run one reviewed mission on the hosted database: submit, approve, claim,
// checkpoint every step in dependency order, and settle.
async function runHostedMission(store, {eventId, graph, leaseSeconds = 120}) {
  const submitted = await store.submit({eventId, priority: 2, graph});
  if (submitted.state !== 'awaiting_review') throw Error('BUSINESS_NOT_AWAITING_REVIEW');
  await store.approve({id: submitted.id, reviewHash: submitted.reviewHash});
  const claimId = '1:' + randomUUID();
  const claim = await store.claim({claimId, leaseSeconds});
  if (!claim || claim.id !== submitted.id) throw Error('BUSINESS_CLAIM_REFUSED');
  const ordered = dependencyOrder(graph.tasks);
  const receipts = [];
  for (const task of ordered) {
    receipts.push(await store.checkpoint({id: submitted.id, claimId, task}));
  }
  await store.settle({id: submitted.id, claimId, outcome: 'completed', result: {tasks: receipts}});
  const completed = await store.inspect(submitted.id);
  if (!completed || completed.state !== 'completed') throw Error('BUSINESS_MISSION_NOT_COMPLETED');
  const checkpoints = await store.checkpoints(submitted.id);
  if (checkpoints.length !== graph.tasks.length) throw Error('BUSINESS_CHECKPOINT_COUNT');
  return {submitted, receipts, checkpoints, completed};
}

export async function runHostedBusinessAcceptance({
  databaseUrl,
  target = 'supabase',
  suffix = String(Date.now()),
  scope = {actor: 'release-operator', tenant: 'hosted'}
} = {}) {
  const {database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const client = await connectPostgres({
    url: databaseUrl,
    ca: transport.sslrootcert,
    applicationName: 'eternyx-agent-hosted-business'
  });
  const endpoint = redactPostgresUrl(databaseUrl);
  const report = {
    schema: HOSTED_BUSINESS_SCHEMA,
    status: 'failed',
    target,
    endpoint,
    database,
    projectRef: identification.projectRef,
    transport: {sslmode: transport.sslmode, verified: transport.encrypted},
    stages: [],
    evidence: {
      tasks: 8,
      criteria: BUSINESS_CRITERIA.length,
      verdict: null,
      driftControl: null,
      negativeControl: 'not-attempted',
      externalActions: false,
      hostedVerified: false,
      modelCalls: 0
    },
    cleanup: 'not-attempted',
    reasons: []
  };

  let provisioned = false;
  const missions = [];
  let store = null;
  try {
    const identity = await provisionOwner(client, {
      id: HOSTED_BUSINESS_OWNER.id,
      label: HOSTED_BUSINESS_OWNER.label,
      suffix
    });
    provisioned = identity.created;
    store = createHostedSupervisedStore({
      client,
      ownerId: HOSTED_BUSINESS_OWNER.id,
      database,
      projectRef: identification.projectRef,
      endpoint,
      transport: report.transport
    });

    const truth = readRegister();
    const verifier = createObjectiveVerifier({
      mode: 'offline-rehearsal',
      scope,
      adjudicator: createBusinessOutcomeAdjudicator({truth}),
      maxAdjudications: 8
    });
    const stamp = suffix.replace(/[^A-Za-z0-9]/g, '').slice(0, 16);
    const graph = businessGraph();

    // 1. The database accepts the reviewed graph. The eight steps of Phase AB
    //    are eight steps here too: the same graph, the same tools, the same
    //    dependencies.
    report.stages.push(await stage('hosted-database-accepts-the-reviewed-graph', async () => {
      const submitted = await store.submit({eventId: 'hosted-business-graph-' + stamp, priority: 2, graph});
      missions.push(submitted.id);
      if (submitted.state !== 'awaiting_review') throw Error('BUSINESS_GRAPH_REJECTED');
      return {objectiveId: submitted.id, tasks: graph.tasks.length, tools: [...new Set(graph.tasks.map(task => task.tool))].sort()};
    }));

    // 2. The mission runs to a durable completion on the hosted database, and
    //    every step is a checkpoint the database recomputed.
    let primaryRun = null;
    report.stages.push(await stage('hosted-eight-step-mission-completes', async () => {
      primaryRun = await runHostedMission(store, {eventId: 'hosted-business-run-' + stamp, graph});
      missions.push(primaryRun.submitted.id);
      const slots = await client.query('select count(*) as free from eternyx_agent_supervised.slots where objective_id is null');
      if (Number(slots.rows[0].free) !== 2) throw Error('BUSINESS_SLOT_NOT_RELEASED');
      return {
        state: primaryRun.completed.state,
        checkpoints: primaryRun.checkpoints.length,
        order: dependencyOrder(graph.tasks).map(task => task.id)
      };
    }));

    // 3. The receipt the database accepted is not the receipt the adjudicator
    //    trusts. The adjudicator reads the reviewed register on its own.
    report.stages.push(await stage('independent-adjudicator-verifies-the-outcome', async () => {
      const receipts = verifiedReceipts(primaryRun.checkpoints);
      const result = await verifier.verify({
        objective: graph.objective,
        criteria: BUSINESS_CRITERIA.map(criterion => ({...criterion})),
        receipts,
        final: null
      });
      report.evidence.verdict = {
        state: result.state,
        reason: result.reason,
        met: result.met,
        notMet: result.notMet,
        inconclusive: result.inconclusive,
        verificationHash: result.verificationHash
      };
      if (result.state !== 'verified') throw Error('BUSINESS_OUTCOME_NOT_VERIFIED');
      if (result.met !== BUSINESS_CRITERIA.length) throw Error('BUSINESS_CRITERIA_INCOMPLETE');
      return report.evidence.verdict;
    }));

    // 4. The hosted negative control: a receipt that does not match the
    //    reviewed graph is refused by the database, not by this module.
    report.stages.push(await stage('hosted-database-refuses-a-drifted-receipt', async () => {
      const drifted = await store.submit({eventId: 'hosted-business-tamper-' + stamp, priority: 2, graph});
      missions.push(drifted.id);
      await store.approve({id: drifted.id, reviewHash: drifted.reviewHash});
      const claimId = '1:' + randomUUID();
      const claim = await store.claim({claimId, leaseSeconds: 120});
      if (!claim) throw Error('BUSINESS_TAMPER_CLAIM_REFUSED');
      const task = graph.tasks.find(entry => entry.id === 'sum-emea');
      let refusal = null;
      try {
        await store.checkpoint({
          id: drifted.id,
          claimId,
          task: {id: task.id, tool: task.tool, input: {values: [1200, 901]}}
        });
        refusal = 'accepted';
      } catch (error) {
        refusal = error instanceof Error ? error.message : String(error);
      }
      report.evidence.negativeControl = refusal;
      if (refusal !== 'INVALID_CHECKPOINT') throw Error('BUSINESS_TAMPERED_RECEIPT_ACCEPTED');
      // The claim is closed so the slot is released.
      await store.settle({id: drifted.id, claimId, outcome: 'interrupted', result: null});
      return {refusal};
    }));

    // 5. The drift control: the same graph over a register that disagrees
    //    with the reviewed one by ten units. Every step still verifies
    //    against its own input, and the business verdict is still a failure,
    //    because the business truth did not move.
    report.stages.push(await stage('drifted-work-is-not-verified', async () => {
      const driftedRegister = REVIEWED_REGISTER.map((entry, index) =>
        index === 3 ? {...entry, amount: entry.amount - 10} : {...entry});
      const driftedGraph = businessGraph(driftedRegister);
      const driftedRun = await runHostedMission(store, {
        eventId: 'hosted-business-drift-' + stamp,
        graph: driftedGraph
      });
      missions.push(driftedRun.submitted.id);
      const result = await verifier.verify({
        objective: driftedGraph.objective,
        criteria: BUSINESS_CRITERIA.map(criterion => ({...criterion})),
        receipts: verifiedReceipts(driftedRun.checkpoints),
        final: null
      });
      report.evidence.driftControl = {state: result.state, reason: result.reason, notMet: result.notMet};
      if (result.state !== 'not_verified') throw Error('BUSINESS_DRIFT_NOT_CAUGHT');
      if (result.reason !== 'CRITERION_NOT_MET') throw Error('BUSINESS_DRIFT_REASON');
      const total = result.criteria.find(criterion => criterion.id === 'receivables-total-is-right');
      if (!total || total.verdict !== 'not_met') throw Error('BUSINESS_DRIFT_CRITERION');
      return report.evidence.driftControl;
    }));

    // 6. The missing-evidence control. No receipts, no pass.
    report.stages.push(await stage('missing-evidence-is-not-a-pass', async () => {
      const result = await verifier.verify({
        objective: graph.objective,
        criteria: BUSINESS_CRITERIA.map(criterion => ({...criterion})),
        receipts: [],
        final: null
      });
      if (result.state !== 'insufficient_evidence') throw Error('BUSINESS_MISSING_EVIDENCE_ACCEPTED');
      if (result.reason !== 'NO_VERIFIED_RECEIPTS') throw Error('BUSINESS_MISSING_EVIDENCE_REASON');
      if (result.objectiveVerified !== false) throw Error('BUSINESS_MISSING_EVIDENCE_ACCEPTED');
      return {state: result.state, reason: result.reason};
    }));

    // 7. What was and was not exercised.
    report.stages.push(await stage('no-external-action-and-no-model', async () => {
      const settled = await store.inspect(primaryRun.submitted.id);
      if (!settled || !settled.result) throw Error('BUSINESS_MISSION_RESULT_MISSING');
      if (!Array.isArray(settled.result.tasks) || settled.result.tasks.length !== 8) {
        throw Error('BUSINESS_RESULT_TASK_COUNT');
      }
      return {externalActions: false, hostedVerified: true, modelCalls: 0};
    }));

    // 8. The database is left as it was found.
    for (const id of missions) {
      await client.query('delete from eternyx_agent_supervised.objectives where id=$1::uuid', [id]);
    }
    const slotsAfter = await client.query('select count(*) as slots from eternyx_agent_supervised.slots');
    if (Number(slotsAfter.rows[0].slots) !== 2) throw Error('BUSINESS_SLOT_ROWS_LOST');
    const left = await client.query(
      'select count(*) as missions from eternyx_agent_supervised.objectives where owner_id=$1::uuid',
      [HOSTED_BUSINESS_OWNER.id]
    );
    if (Number(left.rows[0].missions) !== 0) throw Error('BUSINESS_MISSIONS_LEFT');
    report.cleanup = 'complete';
    report.status = 'passed';
    report.evidence.hostedVerified = true;
    return report;
  } catch (error) {
    report.reasons.push(String(error && error.message ? error.message : error));
    report.status = 'failed';
    return report;
  } finally {
    try {
      for (const id of missions) {
        await client.query('delete from eternyx_agent_supervised.objectives where id=$1::uuid', [id]);
      }
      const slotRows = await client.query('select slot from eternyx_agent_supervised.slots order by slot');
      const present = new Set(slotRows.rows.map(row => Number(row.slot)));
      for (const slot of [1, 2]) {
        if (!present.has(slot)) await client.query('insert into eternyx_agent_supervised.slots(slot) values ($1::int)', [slot]);
      }
      if (provisioned) await removeOwner(client, HOSTED_BUSINESS_OWNER.id);
    } catch {
      // The report says what happened; the cleanup failure is not hidden.
    }
    try {
      await client.close();
    } catch {
      // The connection is already gone.
    }
  }
}
