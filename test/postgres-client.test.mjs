// The offline half of the PostgreSQL wire client.
//
// The client talks to a real server, and it is exercised against a real
// hosted database in the hosted supervised drill. What is checked here is
// the part that can be checked without a network: how a message is framed,
// how a row is decoded, and that a client which is given a broken stream
// stops instead of spinning.
//
// The fixtures here are hand-built wire messages. They are the bytes the
// server sends, so a decoding mistake shows up as a wrong value rather than
// as a missing one.

import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import test from 'node:test';
import {PostgresClient} from '../src/postgres-client.mjs';

// A socket that records what was written and lets a test push bytes into
// the client. When autoAnswer is set, every statement the client writes is
// answered with a ReadyForQuery, so a simple query protocol can be driven
// without a server.
function fakeSocket({autoAnswer = false} = {}) {
  const socket = new EventEmitter();
  socket.written = [];
  socket.write = chunk => {
    socket.written.push(chunk);
    if (autoAnswer) {
      const text = chunk.toString('latin1');
      if (text.includes('BEGIN') || text.includes('COMMIT') || text.includes('ROLLBACK')) {
        setImmediate(() => socket.emit('data', readyForQuery()));
      }
    }
    return true;
  };
  socket.end = () => {
    socket.ended = true;
  };
  socket.destroy = () => {
    socket.destroyed = true;
  };
  return socket;
}

function message(type, payload) {
  const header = Buffer.alloc(5);
  header.writeUInt8(type.charCodeAt(0), 0);
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function cstring(text) {
  return Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0])]);
}

function rowDescription(names) {
  const payload = Buffer.alloc(2);
  payload.writeInt16BE(names.length, 0);
  const parts = [payload];
  for (const name of names) {
    parts.push(cstring(name));
    // table oid, column id, type oid, type size, type modifier, format
    parts.push(Buffer.alloc(18));
  }
  return Buffer.concat(parts);
}

function dataRow(values) {
  const count = Buffer.alloc(2);
  count.writeInt16BE(values.length, 0);
  const parts = [count];
  for (const value of values) {
    if (value === null) {
      const length = Buffer.alloc(4);
      length.writeInt32BE(-1, 0);
      parts.push(length);
      continue;
    }
    const bytes = Buffer.from(String(value), 'utf8');
    const length = Buffer.alloc(4);
    length.writeInt32BE(bytes.length, 0);
    parts.push(length, bytes);
  }
  return Buffer.concat(parts);
}

function readyForQuery(status = 'I') {
  return message('Z', Buffer.from([status.charCodeAt(0)]));
}

test('a row is decoded with its field names', async () => {
  const socket = fakeSocket();
  const client = new PostgresClient(socket, {applicationName: 'test'});
  const result = client.collect();
  socket.emit('data', Buffer.concat([
    message('T', rowDescription(['id', 'name'])),
    message('D', dataRow(['7', 'eternyx'])),
    message('C', cstring('SELECT 1')),
    readyForQuery()
  ]));
  const answered = await result;
  assert.deepEqual(answered.rows, [{id: '7', name: 'eternyx'}]);
  assert.equal(answered.command, 'SELECT 1');
  assert.equal(answered.status, 'I');
});

test('a null column is null and not the text "null"', async () => {
  const socket = fakeSocket();
  const client = new PostgresClient(socket, {applicationName: 'test'});
  const result = client.collect();
  socket.emit('data', Buffer.concat([
    message('T', rowDescription(['id', 'error'])),
    message('D', dataRow(['7', null])),
    readyForQuery()
  ]));
  const answered = await result;
  assert.equal(answered.rows[0].error, null);
});

test('an error is raised with its own code and message', async () => {
  const socket = fakeSocket();
  const client = new PostgresClient(socket, {applicationName: 'test'});
  const result = client.collect();
  const fields = Buffer.concat([
    Buffer.from('S'), cstring('ERROR'),
    Buffer.from('C'), cstring('42P01'),
    Buffer.from('M'), cstring('relation "nope" does not exist'),
    Buffer.from([0])
  ]);
  socket.emit('data', Buffer.concat([message('E', fields), readyForQuery()]));
  await assert.rejects(result, error => {
    assert.equal(error.code, '42P01');
    assert.equal(error.message, 'relation "nope" does not exist');
    return true;
  });
});

test('a message that is split across two reads is not lost', async () => {
  const socket = fakeSocket();
  const client = new PostgresClient(socket, {applicationName: 'test'});
  const result = client.collect();
  const stream = Buffer.concat([
    message('T', rowDescription(['id'])),
    message('D', dataRow(['9'])),
    readyForQuery()
  ]);
  socket.emit('data', stream.subarray(0, 5));
  socket.emit('data', stream.subarray(5));
  const answered = await result;
  assert.deepEqual(answered.rows, [{id: '9'}]);
});

test('a truncated message fails the connection instead of spinning', async () => {
  const socket = fakeSocket();
  const client = new PostgresClient(socket, {applicationName: 'test'});
  const result = client.collect();
  // A length that claims less than the header allows. The reader must not
  // loop on the same bytes for ever: the connection is failed.
  const broken = Buffer.alloc(5);
  broken.writeUInt8('D'.charCodeAt(0), 0);
  broken.writeInt32BE(2, 1);
  socket.emit('data', broken);
  await assert.rejects(result, /PROTOCOL_VIOLATION/);
});

test('a query binds its parameters instead of splicing them into the text', () => {
  const socket = fakeSocket();
  const client = new PostgresClient(socket, {applicationName: 'test'});
  client.collect();
  client.query('select $1::uuid as id', ['10000000-0000-0000-0000-000000000001']);
  const written = Buffer.concat(socket.written);
  // The statement text is in the Parse message; the value is in the Bind
  // message, as a length-prefixed parameter.
  assert.ok(written.includes(Buffer.from('select $1::uuid as id', 'utf8')));
  assert.ok(written.includes(Buffer.from('10000000-0000-0000-0000-000000000001', 'utf8')));
  const text = written.toString('latin1');
  assert.ok(!text.includes('select \'10000000'));
});

test('a null parameter is bound as null', () => {
  const socket = fakeSocket();
  const client = new PostgresClient(socket, {applicationName: 'test'});
  client.collect();
  client.query('select $1::jsonb as value', [null]);
  const written = Buffer.concat(socket.written);
  // The null parameter is the four byte length -1 in the Bind message.
  assert.ok(written.includes(Buffer.from([0xff, 0xff, 0xff, 0xff])));
});

test('a notice is recorded and is not a failure', async () => {
  const socket = fakeSocket();
  const client = new PostgresClient(socket, {applicationName: 'test'});
  const result = client.collect();
  const fields = Buffer.concat([
    Buffer.from('S'), cstring('NOTICE'),
    Buffer.from('M'), cstring('a notice'),
    Buffer.from([0])
  ]);
  socket.emit('data', Buffer.concat([message('N', fields), readyForQuery()]));
  const answered = await result;
  assert.equal(answered.notices.length, 1);
  assert.equal(answered.notices[0].message, 'a notice');
});

test('a transaction rolls back when the work fails', async () => {
  const socket = fakeSocket({autoAnswer: true});
  const client = new PostgresClient(socket, {applicationName: 'test'});
  await assert.rejects(
    () => client.transaction(async () => {
      throw Error('work failed');
    }),
    /work failed/
  );
  const written = Buffer.concat(socket.written);
  assert.ok(written.includes(Buffer.from('BEGIN', 'utf8')));
  assert.ok(written.includes(Buffer.from('ROLLBACK', 'utf8')));
});
