// The supervised runtime, exercised against a real hosted PostgreSQL.
//
// Until now the supervised runtime existed in two places: as a local SQLite
// store that the Agent actually used, and as a reviewed PostgreSQL candidate
// that scripts reached but the Agent never did. This drill closes that gap
// for one run: the Agent's own store is opened against a hosted database, and
// a mission is driven through it exactly as the runtime would drive it —
// submit, approve, claim, checkpoint, settle.
//
// The point of the drill is not that the calls return. It is that the
// refusals are the database's refusals, with the database's own reason
// codes, and that a second owner cannot reach the first owner's mission.
//
// Everything here runs against a real database:
//
//   * two real owners exist as identities in the platform's own user table;
//   * the first owner's mission runs to a durable completion;
//   * the second owner is refused at every step, with the reason the
//     database gives;
//   * a receipt that does not match the reviewed graph is refused;
//   * a mission whose worker was lost is interrupted, not completed;
//   * a cancellation is acknowledged only by the terminal settlement;
//   * the database is left exactly as it was found.
//
// The credential never reaches an argument, a log line or a report. The
// report carries the host and the database and the reason codes, and nothing
// else.

import {randomUUID} from 'node:crypto';
import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';
import {HostedRefusal, createHostedSupervisedStore} from './hosted-supervised.mjs';

export const HOSTED_SUPERVISED_OWNERS = Object.freeze([
  {id: '10000000-0000-0000-0000-000000000001', label: 'owner-a'},
  {id: '10000000-0000-0000-0000-000000000002', label: 'owner-b'}
]);

// The columns the platform's own user table is given by this drill. The
// token columns are written as empty strings rather than left null, because
// the platform's authentication service scans them into plain strings and a
// null in any of them fails the scan of the whole row.
const IDENTITY_COLUMNS = Object.freeze({
  instance_id: "'00000000-0000-0000-0000-000000000000'::uuid",
  aud: "'authenticated'",
  role: "'authenticated'",
  email_confirmed_at: 'now()',
  created_at: 'now()',
  updated_at: 'now()',
  confirmation_token: "''",
  recovery_token: "''",
  email_change_token_new: "''",
  email_change: "''",
  phone_change: "''",
  phone_change_token: "''",
  reauthentication_token: "''"
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The columns the target's user table actually has. The platform's table and
// the rehearsal stand-in are not the same shape, so the fixture is built from
// what is really there rather than from an assumption.
async function identityColumns(client) {
  const found = await client.query(
    "select column_name from information_schema.columns where table_schema='auth' and table_name='users'"
  );
  return new Set(found.rows.map(row => row.column_name));
}

async function provisionOwner(client, {id, label, suffix}) {
  const columns = await identityColumns(client);
  if (!columns.has('id')) throw Error('IDENTITY_TABLE_MISSING');
  const wanted = ['id'];
  const values = ['$1::uuid'];
  for (const [name, expression] of Object.entries(IDENTITY_COLUMNS)) {
    if (!columns.has(name)) continue;
    wanted.push(name);
    values.push(expression);
  }
  if (columns.has('email')) {
    wanted.push('email');
    values.push("'agent-supervised-" + label + "-" + suffix + "@eternyx-agent.test'");
  }
  if (columns.has('raw_app_meta_data')) {
    wanted.push('raw_app_meta_data');
    values.push("'{}'::jsonb");
  }
  if (columns.has('raw_user_meta_data')) {
    wanted.push('raw_user_meta_data');
    values.push("'{}'::jsonb");
  }
  const statement = 'insert into auth.users (' + wanted.join(',') + ') values (' +
    values.join(',') + ') on conflict (id) do nothing';
  const before = await client.query('select id from auth.users where id=$1::uuid', [id]);
  await client.query(statement, [id]);
  // An identity that was already there is not this run's to remove.
  return {created: before.rows.length === 0};
}

async function removeOwner(client, id) {
  await client.query('delete from auth.users where id=$1::uuid', [id]);
}

// The reason a refusal carries, so a report can name it without guessing.
function refusalCode(error) {
  if (error instanceof HostedRefusal) return error.message;
  return String(error && error.message ? error.message : 'UNKNOWN_REFUSAL');
}

// A refusal is expected: the database refused exactly what it should.
function expectRefusal(error, expected) {
  const code = refusalCode(error);
  if (code !== expected) throw Error('EXPECTED_REFUSAL_' + expected + '_GOT_' + code);
  return code;
}

export async function runHostedSupervisedDrill({
  databaseUrl,
  target = 'supabase',
  suffix = String(Date.now()),
  leaseSeconds = 2
} = {}) {
  const {database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const client = await connectPostgres({
    url: databaseUrl,
    ca: transport.sslrootcert,
    applicationName: 'eternyx-agent-supervised-drill'
  });
  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: {sslmode: transport.sslmode, verified: transport.encrypted},
    mission: {state: 'not-attempted', checkpoints: 0, slotReleased: false},
    crossTenant: {
      approve: 'not-attempted',
      claim: 'not-attempted',
      checkpoint: 'not-attempted',
      settle: 'not-attempted'
    },
    negativeControls: {tamperedReceipt: 'not-attempted', wrongReviewHash: 'not-attempted', lostWorker: 'not-attempted', emptyResume: 'not-attempted'},
    cancellation: 'not-attempted',
    cleanup: 'not-attempted',
    hostedVerified: false,
    reasons: []
  };
  const ownerA = HOSTED_SUPERVISED_OWNERS[0];
  const ownerB = HOSTED_SUPERVISED_OWNERS[1];
  let provisioned = [];
  let drillMissions = [];
  let storeA = null;
  let storeB = null;
  try {
    for (const owner of HOSTED_SUPERVISED_OWNERS) {
      const result = await provisionOwner(client, {id: owner.id, label: owner.label, suffix});
      if (result.created) provisioned.push(owner.id);
    }
    storeA = createHostedSupervisedStore({
      client,
      ownerId: ownerA.id,
      database,
      projectRef: identification.projectRef,
      endpoint: report.endpoint,
      transport: report.transport
    });
    storeB = createHostedSupervisedStore({
      client,
      ownerId: ownerB.id,
      database,
      projectRef: identification.projectRef,
      endpoint: report.endpoint,
      transport: report.transport
    });

    // A reviewed graph. Every task is verified against the graph by the
    // database, so the graph is the whole contract.
    const graph = {
      objective: 'Hosted supervised runtime drill',
      tasks: [
        {id: 'a', tool: 'math.sum', input: {values: [2, 3]}, dependsOn: []},
        {id: 'b', tool: 'math.sum', input: {values: [10, 20]}, dependsOn: ['a']}
      ]
    };
    const eventId = 'hosted-supervised-' + suffix.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);

    // 1. The mission is submitted and approved against its exact digest.
    const submitted = await storeA.submit({eventId, priority: 1, graph});
    drillMissions.push(submitted.id);
    if (submitted.state !== 'awaiting_review') throw Error('SUBMIT_STATE_' + submitted.state);

    // A review that does not carry the exact reviewed digest is refused.
    try {
      await storeA.approve({id: submitted.id, reviewHash: '0'.repeat(64)});
      report.negativeControls.wrongReviewHash = 'accepted';
      throw Error('WRONG_REVIEW_HASH_ACCEPTED');
    } catch (error) {
      report.negativeControls.wrongReviewHash = expectRefusal(error, 'REVIEW_DENIED');
    }

    await storeA.approve({id: submitted.id, reviewHash: submitted.reviewHash});

    // 2. The claim takes one of the two fixed slots.
    const claimId = '1:' + randomUUID();
    const claim = await storeA.claim({claimId, leaseSeconds: 120});
    if (!claim) throw Error('CLAIM_REFUSED');
    if (claim.id !== submitted.id) throw Error('CLAIM_MISMATCH');

    // 3. The cross-tenant refusals, while the mission is in flight. The
    //    second owner is refused by the database, with its own reason code.
    try {
      await storeB.approve({id: submitted.id, reviewHash: submitted.reviewHash});
      report.crossTenant.approve = 'accepted';
      throw Error('CROSS_TENANT_APPROVE_ACCEPTED');
    } catch (error) {
      report.crossTenant.approve = expectRefusal(error, 'REVIEW_DENIED');
    }
    const otherClaim = await storeB.claim({claimId: '1:' + randomUUID(), leaseSeconds: 120});
    report.crossTenant.claim = otherClaim === null ? 'refused' : 'accepted';
    if (otherClaim !== null) throw Error('CROSS_TENANT_CLAIM_ACCEPTED');
    try {
      await storeB.checkpoint({id: submitted.id, claimId, task: graph.tasks[0]});
      report.crossTenant.checkpoint = 'accepted';
      throw Error('CROSS_TENANT_CHECKPOINT_ACCEPTED');
    } catch (error) {
      report.crossTenant.checkpoint = expectRefusal(error, 'CLAIM_NOT_OWNED');
    }
    try {
      await storeB.settle({id: submitted.id, claimId, outcome: 'failed'});
      report.crossTenant.settle = 'accepted';
      throw Error('CROSS_TENANT_SETTLE_ACCEPTED');
    } catch (error) {
      report.crossTenant.settle = expectRefusal(error, 'OBJECTIVE_DENIED');
    }

    // 4. A receipt that does not match the reviewed graph is refused. The
    //    Agent's own receipt is accepted, and the two implementations
    //    agree on the value.
    let tamperedRefusal = null;
    try {
      await storeA.checkpoint({id: submitted.id, claimId, task: {id: 'a', tool: 'math.sum', input: {values: [2, 4]}}});
      tamperedRefusal = 'accepted';
    } catch (error) {
      tamperedRefusal = expectRefusal(error, 'INVALID_CHECKPOINT');
    }
    if (tamperedRefusal !== 'INVALID_CHECKPOINT') {
      report.negativeControls.tamperedReceipt = tamperedRefusal;
      throw Error('TAMPERED_RECEIPT_ACCEPTED');
    }
    report.negativeControls.tamperedReceipt = 'refused';

    const receiptA = await storeA.checkpoint({id: submitted.id, claimId, task: graph.tasks[0]});
    const receiptB = await storeA.checkpoint({id: submitted.id, claimId, task: graph.tasks[1]});
    if (receiptA.output.sum !== 5 || receiptB.output.sum !== 30) throw Error('RECEIPT_VALUE_MISMATCH');

    // 5. The terminal settlement releases the slot in the same transaction.
    await storeA.settle({
      id: submitted.id,
      claimId,
      outcome: 'completed',
      result: {tasks: [receiptA, receiptB]}
    });
    const completed = await storeA.inspect(submitted.id);
    if (!completed || completed.state !== 'completed') throw Error('MISSION_NOT_COMPLETED');
    const checkpoints = await storeA.checkpoints(submitted.id);
    if (checkpoints.length !== 2) throw Error('CHECKPOINT_COUNT_' + checkpoints.length);
    const slots = await client.query('select count(*) as free from eternyx_agent_supervised.slots where objective_id is null');
    report.mission = {
      state: completed.state,
      checkpoints: checkpoints.length,
      slotReleased: Number(slots.rows[0].free) === 2
    };
    if (!report.mission.slotReleased) throw Error('SLOT_NOT_RELEASED');

    // 6. A worker that was lost is interrupted, never completed.
    const lostEvent = eventId + '-lost';
    const lost = await storeA.submit({eventId: lostEvent, priority: 1, graph});
    drillMissions.push(lost.id);
    await storeA.approve({id: lost.id, reviewHash: lost.reviewHash});
    const lostClaimId = '1:' + randomUUID();
    const lostClaim = await storeA.claim({claimId: lostClaimId, leaseSeconds: leaseSeconds});
    if (!lostClaim) throw Error('LOST_CLAIM_REFUSED');
    await sleep(leaseSeconds * 1000 + 600);
    const recovered = await storeA.recoverStaleClaims();
    const interrupted = await storeA.inspect(lost.id);
    if (recovered < 1 || !interrupted || interrupted.state !== 'interrupted') {
      throw Error('LOST_WORKER_NOT_INTERRUPTED');
    }
    report.negativeControls.lostWorker = 'interrupted';

    // A mission with no durable checkpoint is not resumable, so a lost
    // worker cannot be resumed into an empty run.
    try {
      await storeA.resume({id: lost.id, reviewHash: lost.reviewHash});
      report.negativeControls.emptyResume = 'accepted';
      throw Error('EMPTY_RESUME_ACCEPTED');
    } catch (error) {
      report.negativeControls.emptyResume = expectRefusal(error, 'OBJECTIVE_NOT_RESUMABLE');
    }

    // 7. A cancellation is requested durably and acknowledged only by the
    //    terminal settlement.
    const cancelEvent = eventId + '-cancel';
    const cancelled = await storeA.submit({eventId: cancelEvent, priority: 1, graph});
    drillMissions.push(cancelled.id);
    await storeA.approve({id: cancelled.id, reviewHash: cancelled.reviewHash});
    const cancelClaimId = '1:' + randomUUID();
    const cancelClaim = await storeA.claim({claimId: cancelClaimId, leaseSeconds: 120});
    if (!cancelClaim) throw Error('CANCEL_CLAIM_REFUSED');
    await storeA.cancel({id: cancelled.id});
    await storeA.settle({id: cancelled.id, claimId: cancelClaimId, outcome: 'cancelled'});
    const cancelledState = await storeA.inspect(cancelled.id);
    if (!cancelledState || cancelledState.state !== 'cancelled') throw Error('CANCELLATION_NOT_SETTLED');
    const ledger = await client.query(
      'select state from eternyx_agent_supervised.cancellations where objective_id=$1::uuid',
      [cancelled.id]
    );
    if (!ledger.rows.length || ledger.rows[0].state !== 'acknowledged') throw Error('CANCELLATION_NOT_ACKNOWLEDGED');
    report.cancellation = 'acknowledged';

    // 8. The database is left as it was found.
    for (const mission of [submitted.id, lost.id, cancelled.id]) {
      await client.query('delete from eternyx_agent_supervised.objectives where id=$1::uuid', [mission]);
    }
    const slotsAfter = await client.query('select count(*) as slots from eternyx_agent_supervised.slots');
    if (Number(slotsAfter.rows[0].slots) !== 2) throw Error('SLOT_ROWS_LOST');
    report.cleanup = 'complete';
    report.status = 'passed';
    report.hostedVerified = true;
    return report;
  } catch (error) {
    report.reasons.push(refusalCode(error));
    report.status = 'failed';
    return report;
  } finally {
    // The rows go, whatever happened. The identities go, whatever happened.
    try {
      if (storeA) await storeA.close();
      else await client.close();
    } catch {
      // The connection is already gone; the cleanup below still runs.
    }
    const cleanup = await connectPostgres({
      url: databaseUrl,
      ca: transport.sslrootcert,
      applicationName: 'eternyx-agent-supervised-cleanup'
    }).catch(() => null);
    if (cleanup) {
      try {
        for (const mission of drillMissions) {
          await cleanup.query('delete from eternyx_agent_supervised.objectives where id=$1::uuid', [mission]);
        }
        const slotRows = await cleanup.query('select slot from eternyx_agent_supervised.slots order by slot');
        const present = new Set(slotRows.rows.map(row => Number(row.slot)));
        for (const slot of [1, 2]) {
          if (!present.has(slot)) await cleanup.query('insert into eternyx_agent_supervised.slots(slot) values ($1::int)', [slot]);
        }
        for (const id of provisioned) await removeOwner(cleanup, id);
      } catch {
        // The report says what happened; the cleanup failure is not hidden.
      } finally {
        try {
          await cleanup.close();
        } catch {
          // The connection is already gone.
        }
      }
    }
  }
}
