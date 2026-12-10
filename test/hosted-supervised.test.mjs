// The offline half of the hosted supervised runtime drill.
//
// The drill itself runs against a real hosted PostgreSQL and is never
// exercised here, because a test that cannot reach the database cannot claim
// that the database was exercised. What is checked here is the part that can
// be checked without a network:
//
//   * the wire client's own rules: what it accepts as a connection string,
//     what it prints, and how it frames a statement;
//   * the store's mapping of intent onto the reviewed database functions,
//     checked against a recording client that stands in for the server;
//   * the refusal reasons the drill asserts, checked against the reviewed
//     SQL, so the drill cannot drift away from the contract it claims.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {root} from '../src/hosted-connection.mjs';
import {
  HostedRefusal,
  createHostedSupervisedStore,
  validOwnerId
} from '../src/hosted-supervised.mjs';
import {
  PostgresError,
  ScramSession,
  parsePostgresUrl,
  redactPostgresUrl
} from '../src/postgres-client.mjs';

const candidate = readFileSync(join(root, 'db', 'supervised-candidate.sql'), 'utf8');
const drill = readFileSync(join(root, 'src', 'hosted-supervised-drill.mjs'), 'utf8');

const OWNER = '10000000-0000-0000-0000-000000000001';
const OTHER = '10000000-0000-0000-0000-000000000002';

// A client that records what it was asked and answers what the test says.
function recordingClient(answers = {}) {
  const calls = [];
  return {
    calls,
    closed: false,
    async query(text, parameters = []) {
      calls.push({text, parameters});
      for (const [pattern, answer] of Object.entries(answers)) {
        if (text.includes(pattern)) {
          if (answer instanceof Error) throw answer;
          return {rows: answer};
        }
      }
      return {rows: []};
    },
    async close() {
      this.closed = true;
    }
  };
}

test('the connection string is parsed and never printed', () => {
  const parsed = parsePostgresUrl('postgresql://user:not-a-credential@db.example.org:5433/app?sslmode=verify-full');
  assert.equal(parsed.host, 'db.example.org');
  assert.equal(parsed.port, 5433);
  assert.equal(parsed.database, 'app');
  assert.equal(parsed.user, 'user');
  assert.equal(parsed.password, 'not-a-credential');
  const label = redactPostgresUrl('postgresql://user:not-a-credential@db.example.org:5433/app');
  assert.equal(label, 'db.example.org:5433/app');
  assert.ok(!label.includes('not-a-credential'));
  assert.ok(!label.includes('user'));
});

test('a connection string that is not one is refused', () => {
  assert.throws(() => parsePostgresUrl('mysql://host/db'), /INVALID_CONNECTION_URL/);
  assert.throws(() => parsePostgresUrl('postgresql://host'), /INVALID_CONNECTION_URL/);
  assert.throws(() => parsePostgresUrl('postgresql://host:99999/db'), /INVALID_CONNECTION_URL/);
});

test('the SCRAM session refuses a nonce it did not start', async () => {
  const session = new ScramSession('user', 'not-a-credential');
  await assert.rejects(
    () => session.clientFinal('r=someoneelse,s=c2FsdA==,i=4096'),
    /SCRAM_NONCE_MISMATCH/
  );
});

test('the server signature is verified, not assumed', () => {
  const session = new ScramSession('user', 'not-a-credential');
  session.serverSignature = 'expected';
  assert.throws(() => session.verifyServerFinal('v=forged'), /SCRAM_SERVER_SIGNATURE_MISMATCH/);
  assert.equal(session.verifyServerFinal('v=expected'), true);
});

test('an owner id is a uuid and nothing else', () => {
  assert.equal(validOwnerId(OWNER), true);
  assert.equal(validOwnerId(OTHER), true);
  assert.equal(validOwnerId('not-a-uuid'), false);
  assert.equal(validOwnerId(''), false);
  assert.equal(validOwnerId(null), false);
});

test('the store refuses to be built without a connection or an owner', () => {
  assert.throws(() => createHostedSupervisedStore({ownerId: OWNER}), /CONNECTION_REQUIRED/);
  assert.throws(() => createHostedSupervisedStore({client: recordingClient(), ownerId: 'x'}), /INVALID_OWNER_ID/);
});

test('a submission is a call to the reviewed create_review', async () => {
  const client = recordingClient({
    'create_review': [{id: 'objective-1'}],
    'from eternyx_agent_supervised.objectives where owner_id': [{
      id: 'objective-1',
      review_hash: 'a'.repeat(64),
      graph_hash: 'b'.repeat(64),
      state: 'awaiting_review'
    }]
  });
  const store = createHostedSupervisedStore({client, ownerId: OWNER});
  const result = await store.submit({eventId: 'event-1', priority: 1, graph: {objective: 'x', tasks: []}});
  assert.equal(result.id, 'objective-1');
  assert.equal(result.state, 'awaiting_review');
  const call = client.calls[0];
  assert.match(call.text, /create_review\(\$1::uuid,\$2::text,\$3::int,\$4::jsonb\)/);
  assert.deepEqual(call.parameters.slice(0, 3), [OWNER, 'event-1', 1]);
  // The graph is bound as a parameter, never spliced into the statement.
  assert.ok(!call.text.includes('"objective"'));
});

test('an approval carries the exact reviewed digest', async () => {
  const client = recordingClient();
  const store = createHostedSupervisedStore({client, ownerId: OWNER});
  await store.approve({id: 'objective-1', reviewHash: 'c'.repeat(64), ttlSeconds: 120});
  const call = client.calls[0];
  assert.match(call.text, /approve_review/);
  assert.deepEqual(call.parameters, [OWNER, 'objective-1', 'c'.repeat(64), 120]);
});

test('a claim that finds nothing is not an error', async () => {
  const empty = recordingClient({'claim_next': [{claim: null}]});
  const emptyStore = createHostedSupervisedStore({client: empty, ownerId: OWNER});
  assert.equal(await emptyStore.claim({claimId: '1:' + OTHER}), null);

  const found = recordingClient({'claim_next': [{
    claim: JSON.stringify({id: 'objective-1', slot: 1, graph: {objective: 'x'}, graphHash: 'b', reviewHash: 'a'})
  }]});
  const foundStore = createHostedSupervisedStore({client: found, ownerId: OWNER});
  const claim = await foundStore.claim({claimId: '1:' + OWNER});
  assert.equal(claim.id, 'objective-1');
  assert.equal(claim.slot, 1);
});

test('the receipt is computed locally and digested by the server', async () => {
  const client = recordingClient({'digest': [{input_hash: 'a'.repeat(64), output_hash: 'b'.repeat(64)}]});
  const store = createHostedSupervisedStore({client, ownerId: OWNER});
  const receipt = await store.receipt({id: 't1', tool: 'math.sum', input: {values: [2, 3]}});
  assert.equal(receipt.taskId, 't1');
  assert.equal(receipt.tool, 'math.sum');
  assert.equal(receipt.inputHash, 'a'.repeat(64));
  assert.equal(receipt.outputHash, 'b'.repeat(64));
  assert.deepEqual(receipt.output, {sum: 5});
  // The digests are the server's, so the server's own canonical form is
  // what the receipt carries, not the local one.
  assert.match(client.calls[0].text, /eternyx_agent_supervised\.digest/);
});

test('a checkpoint is refused by the server when the receipt is wrong', async () => {
  const client = recordingClient({
    'digest': [{input_hash: 'a'.repeat(64), output_hash: 'b'.repeat(64)}],
    'record_checkpoint': new PostgresError({M: 'INVALID_CHECKPOINT', C: 'P0001'})
  });
  const store = createHostedSupervisedStore({client, ownerId: OWNER});
  await assert.rejects(
    () => store.checkpoint({id: 'objective-1', claimId: '1:' + OWNER, task: {id: 't1', tool: 'math.sum', input: {values: [2, 3]}}}),
    error => {
      assert.equal(error instanceof HostedRefusal, true);
      assert.equal(error.message, 'INVALID_CHECKPOINT');
      assert.equal(error.code, 'P0001');
      return true;
    }
  );
});

test('the settlement of a completed mission carries the receipts', async () => {
  const client = recordingClient({
    'digest': [{input_hash: 'a'.repeat(64), output_hash: 'b'.repeat(64)}]
  });
  const store = createHostedSupervisedStore({client, ownerId: OWNER});
  const receipt = await store.receipt({id: 't1', tool: 'math.sum', input: {values: [2, 3]}});
  await store.settle({id: 'objective-1', claimId: '1:' + OWNER, outcome: 'completed', result: {tasks: [receipt]}});
  const call = client.calls[client.calls.length - 1];
  assert.match(call.text, /settle/);
  assert.equal(call.parameters[0], OWNER);
  assert.equal(call.parameters[3], 'completed');
  assert.deepEqual(JSON.parse(call.parameters[4]), {tasks: [receipt]});
});

test('a stale claim is recovered by the server, and the count comes from it', async () => {
  const client = recordingClient({'recover_stale_claims': [{recovered: '2'}]});
  const store = createHostedSupervisedStore({client, ownerId: OWNER});
  assert.equal(await store.recoverStaleClaims(), 2);
});

test('the drill asserts the refusals the reviewed SQL produces', () => {
  // Every refusal the drill expects has to be a reason the reviewed
  // functions can actually raise.
  assert.match(candidate, /RAISE EXCEPTION 'REVIEW_DENIED'/);
  assert.match(candidate, /RAISE EXCEPTION 'CLAIM_NOT_OWNED'/);
  assert.match(candidate, /RAISE EXCEPTION 'OBJECTIVE_DENIED'/);
  assert.match(candidate, /RAISE EXCEPTION 'INVALID_CHECKPOINT'/);
  assert.match(candidate, /RAISE EXCEPTION 'OBJECTIVE_NOT_RESUMABLE'/);
  assert.match(drill, /expectRefusal\(error, 'REVIEW_DENIED'\)/);
  assert.match(drill, /expectRefusal\(error, 'CLAIM_NOT_OWNED'\)/);
  assert.match(drill, /expectRefusal\(error, 'OBJECTIVE_DENIED'\)/);
  assert.match(drill, /expectRefusal\(error, 'INVALID_CHECKPOINT'\)/);
  assert.match(drill, /expectRefusal\(error, 'OBJECTIVE_NOT_RESUMABLE'\)/);
});

test('the drill never claims a hosted run it did not make', () => {
  assert.match(drill, /hostedVerified: false/);
  assert.match(drill, /report\.hostedVerified = true/);
  // The verified flag is only set at the end of a real run.
  const verified = drill.indexOf('report.hostedVerified = true');
  const failed = drill.indexOf('hostedVerified: false');
  assert.ok(verified > failed);
});

test('the drill leaves the database as it found it', () => {
  assert.match(drill, /report\.cleanup = 'complete'/);
  assert.match(drill, /SLOT_ROWS_LOST/);
  assert.match(drill, /delete from eternyx_agent_supervised\.objectives/);
  assert.match(drill, /insert into eternyx_agent_supervised\.slots\(slot\)/);
});
