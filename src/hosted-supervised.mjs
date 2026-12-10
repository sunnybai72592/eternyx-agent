// The supervised runtime, talking to a real hosted PostgreSQL.
//
// The supervised runtime is the durable backend of the Agent: reviewed
// objectives, per-task checkpoints, a cancellation ledger and two fixed
// running slots. Until now that runtime was only durable in the sense that it
// lived in a local file, and the hosted database that holds the same schema
// was reached by scripts and never by the Agent itself. A runtime that cannot
// talk to its own database is a rehearsal of a runtime.
//
// This module is that runtime, hosted. It holds one real connection, speaks
// the wire protocol through `src/postgres-client.mjs`, and calls the same
// reviewed functions the acceptance scripts call:
//
//   create_review, approve_review, claim_next, record_checkpoint, settle,
//   request_cancellation, resume_review, recover_stale_claims
//
// The rules the runtime keeps are the rules the database keeps. The claim is
// taken and the slot is filled in one transaction, the receipt is recomputed
// by the database against the reviewed graph before it is stored, and the
// terminal settlement releases the slot in the same transaction that writes
// the terminal state.
//
// One thing is deliberately not taken from the database: the answer. The
// Agent runs the task with its own local tool registry and then asks the
// database only for the canonical digests of the values it computed. The
// database recomputes the expected output from the reviewed graph with its
// own independent implementation and refuses the receipt if the two
// implementations disagree. A receipt the database accepts is therefore a
// receipt two independent implementations agree on, not a receipt the
// database wrote for itself.

import {runVerifiedTool} from './core.mjs';
import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';

export const HOSTED_SUPERVISED_SCHEMA = 'eternyx_agent_supervised';

// The failure of a hosted call is the database's own failure, with the
// database's own reason code. Nothing here rewrites it.
export class HostedRefusal extends Error {
  constructor(error) {
    super(error && error.message ? error.message : 'HOSTED_REFUSAL');
    this.name = 'HostedRefusal';
    this.code = error && error.code ? error.code : 'HOSTED_REFUSAL';
    this.detail = error && error.detail ? error.detail : null;
  }
}

const OWNER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function validOwnerId(ownerId) {
  return typeof ownerId === 'string' && OWNER_ID_PATTERN.test(ownerId);
}

// The store, over a connection that is already open. The connection is a
// parameter so that the mapping between the runtime's intent and the
// database's statements can be checked without a database.
export function createHostedSupervisedStore({
  client,
  ownerId,
  database = null,
  projectRef = null,
  endpoint = null,
  transport = {sslmode: 'verify-full', verified: true}
} = {}) {
  if (!client) throw Error('CONNECTION_REQUIRED');
  if (!validOwnerId(ownerId)) throw Error('INVALID_OWNER_ID');
  const statements = {count: 0};

  const query = async (text, parameters = []) => {
    statements.count += 1;
    try {
      return await client.query(text, parameters);
    } catch (error) {
      throw new HostedRefusal(error);
    }
  };

  const store = {
    ownerId,
    database,
    projectRef,
    endpoint,
    transport,
    statements,

    // A reviewed objective. Nothing runs until it is approved.
    async submit({eventId, priority, graph}) {
      const created = await query(
        'select eternyx_agent_supervised.create_review($1::uuid,$2::text,$3::int,$4::jsonb) as id',
        [ownerId, eventId, priority, JSON.stringify(graph)]
      );
      const id = created.rows[0].id;
      const row = await query(
        'select id, review_hash, graph_hash, state from eternyx_agent_supervised.objectives where owner_id=$1 and id=$2',
        [ownerId, id]
      );
      return {
        id: row.rows[0].id,
        reviewHash: row.rows[0].review_hash,
        graphHash: row.rows[0].graph_hash,
        state: row.rows[0].state
      };
    },

    // The approval is bound to the exact reviewed digest.
    async approve({id, reviewHash, ttlSeconds = 120}) {
      await query(
        'select eternyx_agent_supervised.approve_review($1::uuid,$2::uuid,$3::text,$4::int)',
        [ownerId, id, reviewHash, ttlSeconds]
      );
      return true;
    },

    // The claim and the slot are taken in one transaction.
    async claim({claimId, leaseSeconds = 120}) {
      const claimed = await query(
        'select eternyx_agent_supervised.claim_next($1::uuid,$2::text,$3::int) as claim',
        [ownerId, claimId, leaseSeconds]
      );
      if (!claimed.rows[0].claim) return null;
      const claim = JSON.parse(claimed.rows[0].claim);
      return {
        id: claim.id,
        slot: claim.slot,
        graph: claim.graph,
        graphHash: claim.graphHash,
        reviewHash: claim.reviewHash
      };
    },

    // The receipt is computed by the Agent and verified by the database.
    async receipt(task) {
      const local = runVerifiedTool(task.tool, task.input, task.id);
      const digests = await query(
        'select eternyx_agent_supervised.digest($1::jsonb) as input_hash, eternyx_agent_supervised.digest($2::jsonb) as output_hash',
        [JSON.stringify(task.input), JSON.stringify(local.output)]
      );
      return {
        taskId: task.id,
        tool: task.tool,
        inputHash: digests.rows[0].input_hash,
        outputHash: digests.rows[0].output_hash,
        output: local.output
      };
    },

    // The durable checkpoint of one verified task.
    async checkpoint({id, claimId, task, threadId = 1}) {
      const receipt = await store.receipt(task);
      await query(
        'select eternyx_agent_supervised.record_checkpoint($1::uuid,$2::uuid,$3::text,$4::text,$5::jsonb,$6::int)',
        [ownerId, id, claimId, task.id, JSON.stringify(receipt), threadId]
      );
      return receipt;
    },

    // The terminal settlement. The slot is released by the same transaction.
    async settle({id, claimId, outcome, result = null}) {
      await query(
        'select eternyx_agent_supervised.settle($1::uuid,$2::uuid,$3::text,$4::text,$5::jsonb)',
        [ownerId, id, claimId, outcome, result ? JSON.stringify(result) : null]
      );
      return true;
    },

    async cancel({id}) {
      await query(
        'select eternyx_agent_supervised.request_cancellation($1::uuid,$2::uuid)',
        [ownerId, id]
      );
      return true;
    },

    // A resumed mission needs a fresh explicit review.
    async resume({id, reviewHash, ttlSeconds = 120}) {
      await query(
        'select eternyx_agent_supervised.resume_review($1::uuid,$2::uuid,$3::text,$4::int)',
        [ownerId, id, reviewHash, ttlSeconds]
      );
      return true;
    },

    // The claims whose lease has expired become interrupted, never completed.
    async recoverStaleClaims() {
      const recovered = await query(
        'select eternyx_agent_supervised.recover_stale_claims($1::uuid) as recovered',
        [ownerId]
      );
      return Number(recovered.rows[0].recovered);
    },

    async inspect(id) {
      const row = await query(
        'select id, state, claim_id, lease_until, review_hash, graph_hash, error, result from eternyx_agent_supervised.objectives where owner_id=$1 and id=$2',
        [ownerId, id]
      );
      if (!row.rows.length) return null;
      const objective = row.rows[0];
      return {
        id: objective.id,
        state: objective.state,
        claimId: objective.claim_id,
        leaseUntil: objective.lease_until,
        reviewHash: objective.review_hash,
        graphHash: objective.graph_hash,
        error: objective.error,
        result: objective.result ? JSON.parse(objective.result) : null
      };
    },

    async checkpoints(id) {
      const rows = await query(
        'select task_id, receipt, thread_id, created_at from eternyx_agent_supervised.task_checkpoints where objective_id=$1 order by created_at, task_id',
        [id]
      );
      return rows.rows.map(row => ({
        taskId: row.task_id,
        receipt: JSON.parse(row.receipt),
        threadId: Number(row.thread_id),
        createdAt: row.created_at
      }));
    },

    async close() {
      await client.close();
    }
  };
  return store;
}

export async function openHostedSupervised({
  databaseUrl,
  target = 'supabase',
  ownerId,
  applicationName = 'eternyx-agent-supervised'
} = {}) {
  if (!validOwnerId(ownerId)) throw Error('INVALID_OWNER_ID');
  const {database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const client = await connectPostgres({url: databaseUrl, ca: transport.sslrootcert, applicationName});
  return createHostedSupervisedStore({
    client,
    ownerId,
    database,
    projectRef: identification.projectRef,
    endpoint: redactPostgresUrl(databaseUrl),
    transport: {sslmode: transport.sslmode, verified: transport.encrypted}
  });
}
