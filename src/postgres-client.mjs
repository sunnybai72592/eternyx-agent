// A PostgreSQL client, without a dependency.
//
// The Agent reached its database through the psql binary, which is enough to
// apply a migration and to run an acceptance script, and not enough to be a
// runtime. A runtime holds a connection, binds parameters, runs a statement
// again and again inside a transaction, and has to know what the server
// answered. Driving all of that through a subprocess means paying a process
// per statement and parsing text that was never meant to be parsed.
//
// So this module speaks the wire protocol itself: the startup message, the
// SCRAM-SHA-256 authentication exchange, the extended query protocol with
// real bound parameters, and the error and notice handling. It uses only
// the Node built-ins, because a runtime that has no dependencies has no
// supply chain to audit and no version to drift.
//
// What it deliberately does not do:
//
//   * it does not pool. One connection is one session, and the supervised
//     runtime decides when it wants a new one;
//   * it does not implement the copy protocol, so a file is moved with the
//     server's own copy command and not through this socket;
//   * it does not implement the replication or the streaming protocols;
//   * it does not trust the server's certificate. The transport is verified
//     against a named trust anchor and a connection that cannot be verified
//     is refused, never downgraded.
//
// The credential never reaches an argument, an environment variable or a
// printed line: it lives in this module's memory for the life of the
// connection and nowhere else.

import {connect as tlsConnect} from 'node:tls';
import {connect as netConnect} from 'node:net';
import {readFileSync, writeSync} from 'node:fs';
import {createHash, createHmac, pbkdf2, randomBytes} from 'node:crypto';

const PROTOCOL_VERSION = 196608;
const SSL_REQUEST_CODE = 80877103;

export function parsePostgresUrl(url) {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//.test(url)) throw Error('INVALID_CONNECTION_URL');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw Error('INVALID_CONNECTION_URL');
  }
  const host = parsed.searchParams.get('host') || parsed.hostname;
  const database = decodeURIComponent(parsed.searchParams.get('dbname') || parsed.pathname.replace(/^\//, '') || '');
  const user = decodeURIComponent(parsed.searchParams.get('user') || parsed.username || '');
  const password = decodeURIComponent(parsed.searchParams.get('password') || parsed.password || '');
  const port = Number(parsed.searchParams.get('port') || parsed.port || 5432);
  if (!host) throw Error('INVALID_CONNECTION_URL');
  if (!database) throw Error('INVALID_CONNECTION_URL');
  if (!user) throw Error('INVALID_CONNECTION_URL');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw Error('INVALID_CONNECTION_URL');
  return {host, port, database, user, password};
}

// The label that is safe to print: the host and the database, never the
// credential and never the user.
export function redactPostgresUrl(url) {
  const {host, port, database} = parsePostgresUrl(url);
  return host + ':' + port + '/' + database;
}

function encodeCString(text) {
  return Buffer.concat([Buffer.from(String(text), 'utf8'), Buffer.from([0])]);
}

function encodeMessage(type, payload) {
  const body = payload === undefined ? Buffer.alloc(0) : payload;
  const header = Buffer.alloc(5);
  header.writeUInt8(type.charCodeAt(0), 0);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

export class PostgresError extends Error {
  constructor(fields) {
    super(fields.M || 'POSTGRES_ERROR');
    this.name = 'PostgresError';
    this.code = fields.C || 'UNKNOWN';
    this.severity = fields.S || 'ERROR';
    this.detail = fields.D || null;
    this.table = fields.t || null;
    this.constraint = fields.n || null;
    this.fields = fields;
  }
}

function parseFields(payload) {
  const fields = {};
  for (let offset = 0; offset < payload.length; offset += 1) {
    const code = payload[offset];
    if (!code) break;
    const end = payload.indexOf(0, offset + 1);
    if (end < 0) break;
    fields[String.fromCharCode(code)] = payload.subarray(offset + 1, end).toString('utf8');
    offset = end;
  }
  return fields;
}

// One connection. The server's messages are read into a queue and answered
// in the order they arrive.
export class PostgresClient {
  constructor(socket, {applicationName}) {
    this.socket = socket;
    this.applicationName = applicationName;
    this.buffer = Buffer.alloc(0);
    this.inbox = [];
    this.waiting = null;
    this.parameters = {};
    this.closed = false;
    socket.on('data', chunk => this.onData(chunk));
    socket.on('error', error => this.onFailure(error));
    socket.on('close', () => {
      this.closed = true;
      this.onFailure(Error('CONNECTION_CLOSED'));
    });
  }

  onFailure(error) {
    this.failure = error;
    if (this.waiting) {
      const waiting = this.waiting;
      this.waiting = null;
      waiting.reject(error);
    }
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 5) {
      const type = String.fromCharCode(this.buffer[0]);
      const length = this.buffer.readInt32BE(1);
      // A length that cannot describe a message is a protocol violation.
      // The connection is failed rather than left to wait for ever.
      if (length < 4) {
        this.onFailure(Error('PROTOCOL_VIOLATION'));
        this.buffer = Buffer.alloc(0);
        break;
      }
      if (this.buffer.length < length + 1) break;
      const payload = this.buffer.subarray(5, length + 1);
      this.buffer = this.buffer.subarray(length + 1);
      if (process.env.ETERNYX_PG_DEBUG) {
        writeSync(2, 'PG ' + type + ' ' + payload.length + '\n');
      }
      this.inbox.push({type, payload});
    }
    if (this.waiting) {
      const waiting = this.waiting;
      this.waiting = null;
      waiting.resolve();
    }
  }

  async next() {
    // A truncated or incomplete message is left in the buffer, so the wait
    // continues until a whole message has arrived. Returning nothing here
    // would make the caller read a message that does not exist.
    for (;;) {
      if (this.inbox.length) return this.inbox.shift();
      if (this.failure) throw this.failure;
      await new Promise((resolve, reject) => {
        this.waiting = {resolve, reject};
      });
    }
  }

  send(buffer) {
    if (this.closed) throw Error('CONNECTION_CLOSED');
    this.socket.write(buffer);
  }

  // One statement, with bound parameters, in the extended query protocol.
  // The parameters are bound by the server, so a value is never spliced
  // into the statement text.
  async query(text, parameters = []) {
    const parse = Buffer.concat([encodeCString(''), encodeCString(text), Buffer.from([0, 0])]);
    const bound = [];
    for (const parameter of parameters) {
      if (parameter === null || parameter === undefined) {
        bound.push(Buffer.from([0xff, 0xff, 0xff, 0xff]));
        continue;
      }
      const bytes = Buffer.from(String(parameter), 'utf8');
      const length = Buffer.alloc(4);
      length.writeInt32BE(bytes.length);
      bound.push(length, bytes);
    }
    const count = Buffer.alloc(2);
    count.writeInt16BE(parameters.length);
    const bind = Buffer.concat([encodeCString(''), encodeCString(''), Buffer.from([0, 0]), count, ...bound, Buffer.from([0, 0])]);
    const max = Buffer.alloc(4);
    max.writeInt32BE(0);
    this.send(Buffer.concat([
      encodeMessage('P', parse),
      encodeMessage('B', bind),
      encodeMessage('D', Buffer.concat([Buffer.from('P'), encodeCString('')])),
      encodeMessage('E', Buffer.concat([encodeCString(''), max])),
      encodeMessage('S')
    ]));
    return this.collect();
  }

  // A statement without parameters, which is the only way to run several
  // statements in one transaction.
  async execute(text) {
    this.send(encodeMessage('Q', Buffer.concat([encodeCString(text)])));
    return this.collect();
  }

  async collect() {
    const result = {rows: [], fields: [], notices: [], command: null, status: null};
    let failure = null;
    for (;;) {
      const message = await this.next();
      if (message.type === 'T') {
        const count = message.payload.readInt16BE(0);
        let offset = 2;
        result.fields = [];
        for (let index = 0; index < count; index += 1) {
          const end = message.payload.indexOf(0, offset);
          result.fields.push(message.payload.subarray(offset, end).toString('utf8'));
          offset = end + 1 + 18;
        }
        continue;
      }
      if (message.type === 'D') {
        const count = message.payload.readInt16BE(0);
        let offset = 2;
        const row = {};
        for (let index = 0; index < count; index += 1) {
          const length = message.payload.readInt32BE(offset);
          offset += 4;
          if (length === -1) {
            row[result.fields[index] ?? 'column' + index] = null;
            continue;
          }
          row[result.fields[index] ?? 'column' + index] = message.payload.subarray(offset, offset + length).toString('utf8');
          offset += length;
        }
        result.rows.push(row);
        continue;
      }
      if (message.type === 'C') {
        result.command = message.payload.subarray(0, message.payload.indexOf(0)).toString('utf8');
        continue;
      }
      if (message.type === 'I') {
        result.command = 'EMPTY';
        continue;
      }
      if (message.type === 'N') {
        result.notices.push(new PostgresError(parseFields(message.payload)));
        continue;
      }
      if (message.type === 'E') {
        failure = new PostgresError(parseFields(message.payload));
        continue;
      }
      if (message.type === 'S') {
        const end = message.payload.indexOf(0);
        const key = message.payload.subarray(0, end).toString('utf8');
        const value = message.payload.subarray(end + 1, message.payload.indexOf(0, end + 1)).toString('utf8');
        this.parameters[key] = value;
        continue;
      }
      if (message.type === 'Z') {
        result.status = String.fromCharCode(message.payload[0]);
        if (failure) throw failure;
        return result;
      }
    }
  }

  // A transaction. Everything the callback asks for is one unit of work, and
  // the unit of work is the transaction, not the statement.
  async transaction(callback) {
    await this.execute('BEGIN');
    try {
      const result = await callback(this);
      await this.execute('COMMIT');
      return result;
    } catch (error) {
      try {
        await this.execute('ROLLBACK');
      } catch {
        // The connection is already broken; the original error is the one
        // that matters.
      }
      throw error;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.write(encodeMessage('X'));
    } catch {
      // The socket is already gone.
    }
    this.socket.end();
  }
}

// SCRAM-SHA-256, as the server and the client both know it.
function xor(left, right) {
  const out = Buffer.alloc(left.length);
  for (let index = 0; index < left.length; index += 1) out[index] = left[index] ^ right[index];
  return out;
}

function hmac(key, text) {
  return createHmac('sha256', key).update(text).digest();
}

export class ScramSession {
  constructor(user, password) {
    this.user = user;
    this.password = password;
    this.nonce = randomBytes(24).toString('base64');
  }

  clientFirstBare() {
    return 'n=,r=' + this.nonce;
  }

  clientFirst() {
    return 'n,,' + this.clientFirstBare();
  }

  async clientFinal(serverFirst) {
    const attributes = Object.fromEntries(serverFirst.split(',').map(part => {
      const index = part.indexOf('=');
      return [part.slice(0, index), part.slice(index + 1)];
    }));
    if (!attributes.r || !attributes.s || !attributes.i) throw Error('SCRAM_SERVER_FIRST_INVALID');
    if (!attributes.r.startsWith(this.nonce)) throw Error('SCRAM_NONCE_MISMATCH');
    const salt = Buffer.from(attributes.s, 'base64');
    const iterations = Number(attributes.i);
    if (!Number.isInteger(iterations) || iterations < 1) throw Error('SCRAM_ITERATIONS_INVALID');
    const salted = await new Promise((resolve, reject) => {
      pbkdf2(Buffer.from(this.password, 'utf8'), salt, iterations, 32, 'sha256', (error, key) => {
        if (error) reject(error);
        else resolve(key);
      });
    });
    const clientKey = hmac(salted, 'Client Key');
    const storedKey = createHash('sha256').update(clientKey).digest();
    const withoutProof = 'c=biws,r=' + attributes.r;
    const authMessage = this.clientFirstBare() + ',' + serverFirst + ',' + withoutProof;
    const signature = hmac(storedKey, authMessage);
    const proof = xor(clientKey, signature).toString('base64');
    const serverKey = hmac(salted, 'Server Key');
    this.serverSignature = hmac(serverKey, authMessage).toString('base64');
    return withoutProof + ',p=' + proof;
  }

  verifyServerFinal(serverFinal) {
    const signature = /v=([^,]+)/.exec(serverFinal);
    if (!signature) throw Error('SCRAM_SERVER_FINAL_INVALID');
    if (signature[1] !== this.serverSignature) throw Error('SCRAM_SERVER_SIGNATURE_MISMATCH');
    return true;
  }
}

function startupMessage({user, database, applicationName}) {
  const version = Buffer.alloc(4);
  version.writeInt32BE(PROTOCOL_VERSION);
  const payload = Buffer.concat([
    version,
    encodeCString('user'), encodeCString(user),
    encodeCString('database'), encodeCString(database),
    encodeCString('application_name'), encodeCString(applicationName),
    encodeCString('client_encoding'), encodeCString('UTF8'),
    Buffer.from([0])
  ]);
  // The startup message is the only message without a type byte.
  const header = Buffer.alloc(4);
  header.writeInt32BE(payload.length + 4);
  return Buffer.concat([header, payload]);
}

// Open a connection. The transport is verified before the credential is
// sent, and a certificate that cannot be verified ends the connection.
export async function connectPostgres({
  url,
  ca = null,
  applicationName = 'eternyx-agent',
  timeoutMs = 20000,
  // The name the certificate is verified against. It defaults to the host in
  // the URL. A drill that reaches the database through a local proxy connects
  // to the proxy's address and still verifies the real host's certificate, so
  // it passes the real host here.
  tlsServername = null
} = {}) {
  const {host, port, database, user, password} = parsePostgresUrl(url);
  const raw = await new Promise((resolve, reject) => {
    const connection = netConnect({host, port});
    connection.setTimeout(timeoutMs, () => connection.destroy(Error('CONNECTION_TIMEOUT')));
    connection.once('connect', () => resolve(connection));
    connection.once('error', reject);
  });
  let socket = null;
  try {
    // The server is asked for TLS before the handshake, in the clear, the way
    // the protocol says: the answer is a single byte that says whether the
    // transport may be encrypted.
    const request = Buffer.alloc(8);
    request.writeInt32BE(8, 0);
    request.writeInt32BE(SSL_REQUEST_CODE, 4);
    raw.write(request);
    const answer = await new Promise((resolve, reject) => {
      const onData = chunk => {
        raw.removeListener('data', onData);
        resolve(chunk.toString('utf8', 0, 1));
      };
      raw.once('data', onData);
      raw.once('error', reject);
      raw.once('close', () => reject(Error('CONNECTION_CLOSED')));
    });
    if (answer !== 'S') throw Error('TLS_REFUSED_BY_SERVER');
    raw.pause();
    const options = {
      socket: raw,
      servername: tlsServername || host,
      rejectUnauthorized: true
    };
    if (ca) options.ca = readFileSync(ca, 'utf8');
    socket = await new Promise((resolve, reject) => {
      const secure = tlsConnect(options, () => resolve(secure));
      secure.once('error', reject);
    });
    const client = new PostgresClient(socket, {applicationName});
    try {
      await authenticate(client, {user, database, password});
    } catch (error) {
      socket.destroy();
      throw error;
    }
    client.endpoint = host + ':' + port + '/' + database;
    return client;
  } catch (error) {
    raw.destroy();
    throw error;
  }
}

async function authenticate(client, {user, database, password}) {
  client.send(startupMessage({user, database, applicationName: client.applicationName}));
  let scram = null;
  for (;;) {
    const message = await client.next();
    if (message.type === 'S') {
      const end = message.payload.indexOf(0);
      const key = message.payload.subarray(0, end).toString('utf8');
      const value = message.payload.subarray(end + 1, message.payload.indexOf(0, end + 1)).toString('utf8');
      client.parameters[key] = value;
      continue;
    }
    if (message.type === 'K') continue;
    // The server says it is ready only after the authentication exchange and
    // the parameter report are done, so the ready flag ends the handshake.
    if (message.type === 'Z') return;
    if (message.type === 'E') throw new PostgresError(parseFields(message.payload));
    if (message.type !== 'R') continue;
    const code = message.payload.readInt32BE(0);
    if (code === 0) continue;
    if (code === 3) {
      client.send(encodeMessage('p', encodeCString(password)));
      continue;
    }
    if (code === 5) {
      const salt = message.payload.subarray(4, 8);
      const inner = createHash('md5').update(password + user).digest('hex');
      const outer = createHash('md5').update(Buffer.concat([Buffer.from(inner, 'utf8'), salt])).digest('hex');
      client.send(encodeMessage('p', encodeCString('md5' + outer)));
      continue;
    }
    if (code === 10) {
      const mechanisms = message.payload.subarray(4).toString('utf8').split('\0').filter(Boolean);
      if (!mechanisms.includes('SCRAM-SHA-256')) throw Error('SCRAM_MECHANISM_UNSUPPORTED');
      scram = new ScramSession(user, password);
      const first = Buffer.from(scram.clientFirst(), 'utf8');
      const length = Buffer.alloc(4);
      length.writeInt32BE(first.length);
      client.send(encodeMessage('p', Buffer.concat([encodeCString('SCRAM-SHA-256'), length, first])));
      continue;
    }
    if (code === 11) {
      const serverFirst = message.payload.subarray(4).toString('utf8');
      const final = await scram.clientFinal(serverFirst);
      client.send(encodeMessage('p', Buffer.from(final, 'utf8')));
      continue;
    }
    if (code === 12) {
      scram.verifyServerFinal(message.payload.subarray(4).toString('utf8'));
      continue;
    }
    throw Error('AUTHENTICATION_METHOD_UNSUPPORTED');
  }
}
