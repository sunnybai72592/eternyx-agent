// The mission plane, exercised against a real hosted PostgreSQL.
//
// The Muse thread store is one SQLite file on one machine, so a mission is
// only as durable as the process that wrote it and only as joinable as the
// one host that owns it. This drill opens the hosted mission plane against a
// real database and drives the whole lifecycle through it:
//
//   * the agent runs a goal whose plan pauses for an approval, and the thread
//     it wrote — the goal, the expectation, the plan, the approval notice —
//     lives in the database;
//   * the approval is granted with the exact typed confirmation, the run
//     finishes and the receipt is in the same hash chain;
//   * the connection that ran the mission is closed and a second host opens
//     its own connection to the same database: the thread, the turns, the
//     hash chain, the charges and the audit entries are all still there, and
//     they are the same ones;
//   * the work is replayed from the second host: the same approval cannot be
//     used twice, the same charge key charges the mission once and not twice,
//     and the same audit entry is recorded once and not twice.
//
// The replay is the point. A plane that survives a restart but charges twice
// on a retry is not a plane of record, it is a leak.
//
// The credential never reaches an argument, a log line or a report. The
// report carries the host, the database and the reason codes.
//
// What this does not close: this drill proves that the mission plane survives
// a restart and is shared by two hosts, and nothing more. It does not make
// the agent's own deployment restartable — a scheduler, a supervisor and a
// rollout are a different gate. It does not make the memories hosted: the
// episodes the agent recalls are still in a local file. It does not encrypt
// the rows at rest, it does not replicate, and it does not set a retention
// policy for a mission a person asked to be forgotten. It uses the rehearsal
// database, not the canonical project, unless the operator names the
// canonical one, and the release gate still reports `productionReady: false`.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root, resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';
import { createHostedThreadStore, MISSION_SCHEMA } from './muse/hosted-thread-store.mjs';
import { finalizeDrillReport, runVerifiedCleanup } from './hosted-drill-cleanup.mjs';
import { createMuse } from './muse/orchestrator.mjs';
import { createModelGateway, scriptedGateway } from './muse/model-gateway.mjs';
import { createLocalToolExecutor } from './muse/executor.mjs';

const CANDIDATE = 'db/mission-candidate.sql';

const TOOL_STEP = { id: 'step-1', kind: 'tool', title: 'Measure', tool: 'text.stats', input: { text: 'red blue' } };
const APPROVAL_STEP = { id: 'step-2', kind: 'approval', title: 'Confirm the measure', question: 'Run the measure?', risk: 'low' };
const RESPOND_STEP = { id: 'step-3', kind: 'respond', title: 'Answer', text: 'Measured the text and recorded the evidence.' };
const PLAN = { objective: 'measure "red blue"', steps: [TOOL_STEP, APPROVAL_STEP, RESPOND_STEP] };

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

async function ensureSchema(client) {
  const found = await client.query(
    "select nspname from pg_namespace where nspname='" + MISSION_SCHEMA + "'"
  );
  if (found.rows.length) return { applied: false, schema: MISSION_SCHEMA };
  const sql = readFileSync(join(root, CANDIDATE), 'utf8');
  await client.execute(sql);
  return { applied: true, schema: MISSION_SCHEMA };
}

export async function runHostedMissionDrill({
  databaseUrl,
  target = 'rehearsal',
  suffix = String(Date.now()),
  applicationName = 'eternyx-agent-mission-drill'
} = {}) {
  const { database, identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const threadId = 'mission-' + suffix;
  const missionId = threadId;
  // The scope names this drill and this drill only, so the cleanup deletes
  // exactly its own rows and never another drill's.
  const scope = { actor: 'mission-drill-' + suffix, tenant: 'drill-' + suffix };
  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    schema: { applied: false, name: MISSION_SCHEMA },
    agent: { started: false, waitingForApproval: false, resumed: false, verdict: null },
    durability: { turnsOnHostA: 0, turnsOnHostB: 0, chainVerifiedOnHostB: false, threadReadOnHostB: false },
    costs: { chargedMicro: 0, replayChargedAgain: false, microOnHostB: 0 },
    audit: { recorded: false, replayRecordedAgain: false, entriesOnHostB: 0, chainVerifiedOnHostB: false },
    replay: { approvalRefused: false, chargeRefused: false, auditRefused: false },
    cleanup: 'not-attempted',
    cleanupVerified: false,
    cleanupDetail: null,
    workCompleted: false,
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: this drill proves that the mission plane survives a restart and is shared by two ' +
      'hosts, and nothing more — it does not make the agent\'s own deployment restartable, the memories the agent ' +
      'recalls are still local, the rows are not encrypted at rest by anything here, there is no replication and no ' +
      'retention policy for a mission a person asked to be forgotten; the database used here is the rehearsal ' +
      'database and not the canonical project unless the operator names the canonical one; and the release gate ' +
      'still reports `productionReady: false`.'
  };

  let clientA = null;
  let clientB = null;
  let storeA = null;
  let storeB = null;
  let createdSchema = false;
  let cleanup = { status: 'failed', verified: false, reasons: ['CLEANUP_NOT_REACHED'], detail: null };
  try {
    clientA = await connectPostgres({ url: databaseUrl, ca: transport.sslrootcert, applicationName: applicationName + '-host-a' });
    report.externalActions = true;
    const schema = await ensureSchema(clientA);
    report.schema = { applied: schema.applied, name: schema.schema };
    createdSchema = schema.applied;

    storeA = createHostedThreadStore({ client: clientA });

    // The agent runs against the hosted plane, not against a local file.
    const muse = createMuse({
      store: storeA,
      gateway: createModelGateway({ adapter: scriptedGateway([PLAN]) }),
      executor: createLocalToolExecutor()
    });

    const started = await muse.startAndRun(scope, { threadId, title: 'Durable state', objective: PLAN.objective });
    report.agent.started = true;
    report.agent.waitingForApproval = started.status === 'waiting' && started.reason === 'APPROVAL_REQUIRED';
    if (!report.agent.waitingForApproval) throw Error('THE_AGENT_DID_NOT_ASK_FOR_APPROVAL');

    // The approval is granted with the exact typed confirmation.
    const pending = await storeA.turns(scope, threadId);
    const asked = [...pending].reverse().find(turn => turn.kind === 'notice' && turn.body?.reason === 'APPROVAL_REQUIRED');
    if (!asked) throw Error('APPROVAL_NOTICE_MISSING');
    const resumed = await muse.resume(scope, threadId, {
      approvalId: asked.body.approvalId,
      confirmation: 'APPROVE ' + asked.body.approvalId
    });
    report.agent.resumed = resumed.status === 'done';
    report.agent.verdict = resumed.verdict ?? null;
    if (resumed.status !== 'done') throw Error('THE_AGENT_DID_NOT_FINISH');

    const turnsA = await storeA.turns(scope, threadId);
    report.durability.turnsOnHostA = turnsA.length;
    const verifiedA = await storeA.verify(scope, threadId);
    if (!verifiedA.ok) throw Error('THE_CHAIN_DID_NOT_VERIFY_ON_HOST_A');

    // The mission's money and its audit trail carry the same mission id.
    const charge = await storeA.charge(scope, missionId, { key: 'step-1', micro: 2500, tool: 'text.stats' });
    if (!charge.charged) throw Error('THE_CHARGE_WAS_NOT_RECORDED');
    report.costs.chargedMicro = charge.micro;
    const audited = await storeA.audit(scope, missionId, {
      event: 'MISSION_COMPLETED',
      key: missionId + ':completed',
      data: { verdict: resumed.verdict ?? null, turns: turnsA.length }
    });
    if (!audited.recorded) throw Error('THE_AUDIT_ENTRY_WAS_NOT_RECORDED');
    report.audit.recorded = true;

    // The host goes away. The connection that ran the mission is closed and
    // never reopened.
    await storeA.close();
    storeA = null;
    clientA = null;

    // A second host, with its own connection, reads the same mission back.
    clientB = await connectPostgres({ url: databaseUrl, ca: transport.sslrootcert, applicationName: applicationName + '-host-b' });
    storeB = createHostedThreadStore({ client: clientB });
    const threadB = await storeB.thread(scope, threadId);
    report.durability.threadReadOnHostB = threadB !== null;
    if (!threadB) throw Error('THE_THREAD_DID_NOT_SURVIVE_THE_RESTART');
    const turnsB = await storeB.turns(scope, threadId);
    report.durability.turnsOnHostB = turnsB.length;
    if (turnsB.length !== turnsA.length) throw Error('THE_TURNS_CHANGED_ACROSS_THE_RESTART');
    const verifiedB = await storeB.verify(scope, threadId);
    report.durability.chainVerifiedOnHostB = verifiedB.ok === true;
    if (!verifiedB.ok) throw Error('THE_CHAIN_DID_NOT_VERIFY_ON_HOST_B');
    const chargesB = await storeB.charges(scope, missionId);
    report.costs.microOnHostB = chargesB.reduce((total, entry) => total + entry.micro, 0);
    if (report.costs.microOnHostB !== report.costs.chargedMicro) throw Error('THE_COST_DID_NOT_SURVIVE_THE_RESTART');
    const auditB = await storeB.auditEntries(scope, missionId);
    report.audit.entriesOnHostB = auditB.length;
    const auditVerified = await storeB.verifyAudit(scope, missionId);
    report.audit.chainVerifiedOnHostB = auditVerified.ok === true;
    if (!auditVerified.ok) throw Error('THE_AUDIT_CHAIN_DID_NOT_VERIFY');

    // The work is replayed from the second host. The approval that was
    // already granted cannot be granted again, the charge is not charged
    // again, and the audit entry is not recorded again.
    const replayedApproval = await storeB.audit(scope, missionId, {
      event: 'MISSION_COMPLETED',
      key: missionId + ':completed',
      data: { verdict: resumed.verdict ?? null, turns: turnsA.length }
    });
    report.audit.replayRecordedAgain = replayedApproval.recorded === true;
    if (report.audit.replayRecordedAgain) throw Error('THE_REPLAYED_AUDIT_ENTRY_WAS_RECORDED_TWICE');
    report.audit.replayRefused = replayedApproval.duplicate === true;
    report.replay.auditRefused = replayedApproval.duplicate === true;

    const replayedCharge = await storeB.charge(scope, missionId, { key: 'step-1', micro: 2500, tool: 'text.stats' });
    report.costs.replayChargedAgain = replayedCharge.charged === true;
    if (report.costs.replayChargedAgain) throw Error('THE_REPLAYED_CHARGE_WAS_CHARGED_TWICE');
    report.replay.chargeRefused = replayedCharge.charged === false && replayedCharge.micro === report.costs.chargedMicro;
    const microAfterReplay = await storeB.chargedMicro(scope, missionId);
    if (microAfterReplay !== report.costs.chargedMicro) throw Error('THE_MISSION_WAS_CHARGED_TWICE');

    const museB = createMuse({
      store: storeB,
      gateway: createModelGateway({ adapter: scriptedGateway([PLAN]) }),
      executor: createLocalToolExecutor()
    });
    await museB.resume(scope, threadId, {
      approvalId: asked.body.approvalId,
      confirmation: 'APPROVE ' + asked.body.approvalId
    }).then(
      () => { throw Error('EXPECTED_REFUSAL_THE_APPROVAL_WAS_GRANTED_TWICE'); },
      error => {
        const code = failure(error);
        if (code !== 'THREAD_NOT_WAITING') throw Error('EXPECTED_REFUSAL_THE_APPROVAL_WAS_GRANTED_TWICE_GOT_' + code);
      }
    );
    report.replay.approvalRefused = true;

    report.workCompleted = true;
  } catch (error) {
    report.reasons.push(failure(error));
  } finally {
    // The drill leaves the database as it found it: the mission rows are gone
    // by the cascade, and a schema the drill created is dropped again.
    // The drill leaves the database as it found it: the mission rows are gone
    // by the cascade, and a schema the drill created is dropped again — from
    // whichever connection is still open, because the host that created the
    // schema may already be gone.
    const live = clientB || clientA;
    cleanup = await runVerifiedCleanup(live, {
      deletes: [{
        label: 'missions',
        sql: 'delete from ' + MISSION_SCHEMA + '.missions where actor=$1 and tenant=$2',
        parameters: [scope.actor, scope.tenant]
      }],
      // The read-back is independent of the delete: the rows are counted
      // again, and a delete that silently did nothing must not pass.
      verifications: [{
        label: 'missions',
        sql: 'select count(*)::int as count from ' + MISSION_SCHEMA + '.missions where actor=$1 and tenant=$2',
        parameters: [scope.actor, scope.tenant]
      }],
      drops: createdSchema ? [MISSION_SCHEMA] : []
    });
    report.cleanupDetail = cleanup.detail;
    try { if (storeB) await storeB.close(); } catch {}
    try { if (storeA) await storeA.close(); } catch {}
    try { if (clientB) await clientB.close(); } catch {}
    try { if (clientA) await clientA.close(); } catch {}
  }
  // The verdict is calculated after the cleanup has run, so a cleanup that
  // failed can never be reported as a pass.
  finalizeDrillReport(report, cleanup);
  return report;
}
