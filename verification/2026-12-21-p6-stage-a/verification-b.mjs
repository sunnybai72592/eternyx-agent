#!/usr/bin/env node
// Verification B — the channel transport against a controlled HTTPS recorder.
//
// The recorder is a local HTTPS server in this sandbox, with a certificate
// issued by a local CA that exists only for this run. It is bound to
// 127.0.0.1 on an ephemeral port. It forwards nothing, reaches nobody, and
// cannot reach a human being: the only address it will ever serve is the
// loopback interface.
//
// The transport under test is the real `createChannelTransport` from
// `src/channel-delivery.mjs`, with the real global fetch, so the TLS
// verification, the status handling, the idempotency key and the timeout are
// the production code paths and not a stub.
//
// The runner in this file starts the recorder; `verification-b-client.mjs` is
// the child process that performs the deliveries, because the trust anchor
// has to be in the environment before the process starts.

import { createServer } from 'node:https';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { deriveDeliveryKey } from '../../src/channel-delivery.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, 'evidence');
mkdirSync(OUT, {recursive: true});

// --------------------------------------------------------------- local CA
const CA_KEY = join(OUT, 'recorder-ca.key');
const CA_CRT = join(OUT, 'recorder-ca.crt');
const SRV_KEY = join(OUT, 'recorder.key');
const SRV_CRT = join(OUT, 'recorder.crt');
const EXT = join(OUT, 'recorder.ext');

writeFileSync(EXT, 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');

execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', CA_KEY, '-out', CA_CRT,
  '-days', '2', '-subj', '/CN=Stage A Local Recorder CA'], {stdio: 'ignore'});
execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', SRV_KEY, '-out', join(OUT, 'recorder.csr'),
  '-subj', '/CN=localhost'], {stdio: 'ignore'});
execFileSync('openssl', ['x509', '-req', '-in', join(OUT, 'recorder.csr'), '-CA', CA_CRT, '-CAkey', CA_KEY,
  '-CAcreateserial', '-out', SRV_CRT, '-days', '2', '-extfile', EXT], {stdio: 'ignore'});

// --------------------------------------------------------------- recorder
const recorded = [];

const server = createServer({key: readFileSync(SRV_KEY), cert: readFileSync(SRV_CRT)}, (req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    recorded.push({
      at: new Date().toISOString(),
      method: req.method,
      path: req.url,
      headers: req.headers,
      bodyLength: body.length,
      body: body.toString('utf8')
    });
    // The path names the case the recorder is being asked to play, so one
    // recorder serves every case and each case is addressed by its own
    // endpoint.
    if (req.url === '/recorder/error') {
      res.writeHead(500, {'Content-Type': 'application/json'});
      res.end('{"error":"recorder-forced-failure"}');
      return;
    }
    if (req.url === '/recorder/slow') {
      // Deliberately longer than the transport's deadline. The connection is
      // held open and the body is written after the deadline has passed.
      setTimeout(() => {
        try {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end('{"ok":true}');
        } catch { /* the client already gave up */ }
      }, 8000);
      return;
    }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end('{"ok":true}');
  });
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const port = server.address().port;
const endpoint = 'https://127.0.0.1:' + port;

writeFileSync(join(OUT, 'recorder-endpoint.txt'), endpoint + '\n');

// The child performs the deliveries. NODE_EXTRA_CA_CERTS makes the local CA
// trusted for the real global fetch, so the TLS verification on the wire is
// genuine and the only way it can pass is by verifying the certificate.
// The child performs the deliveries. NODE_EXTRA_CA_CERTS makes the local CA
// trusted for the real global fetch, so the TLS verification on the wire is
// genuine and the only way it can pass is by verifying the certificate.
//
// The child is spawned asynchronously on purpose: the recorder lives in this
// process, and a synchronous child would block this process's event loop, so
// the recorder would never answer and every delivery would time out.
const child = await new Promise((resolve, reject) => {
  const proc = spawn(process.execPath, [join(here, 'verification-b-client.mjs'), endpoint], {
    env: {...process.env, NODE_EXTRA_CA_CERTS: CA_CRT}
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', chunk => { stdout += chunk; });
  proc.stderr.on('data', chunk => { stderr += chunk; });
  proc.on('error', reject);
  proc.on('close', code => {
    if (code !== 0) reject(new Error('RECORDER_CLIENT_FAILED: ' + (stderr.trim() || 'exit ' + code)));
    else resolve(stdout);
  });
});

const clientReport = JSON.parse(child);
await new Promise(resolve => server.close(resolve));

// The recorder's own view of every request it served.
writeFileSync(join(OUT, 'recorder-requests.json'), JSON.stringify(recorded, null, 2) + '\n');

// The recorder's count per path is the independent witness for "no retry":
// the transport may claim it stopped, but the recorder is what the network
// actually saw.
const byPath = {};
for (const entry of recorded) byPath[entry.path] = (byPath[entry.path] || 0) + 1;
const okRequests = recorded.filter(entry => entry.path === '/recorder/ok');
const errorRequests = recorded.filter(entry => entry.path === '/recorder/error');
const slowRequests = recorded.filter(entry => entry.path === '/recorder/slow');

const sha256 = text => createHash('sha256').update(text).digest('hex');
const idemOf = entry => entry.headers['idempotency-key'] || null;

const okEntry = okRequests[0] || null;
const observations = {
  ...clientReport.observations,
  recorderCounts: byPath,
  requestPaths: recorded.map(entry => entry.path),
  okRequest: okEntry ? {
    method: okEntry.method,
    contentType: okEntry.headers['content-type'] || null,
    bodyLength: okEntry.bodyLength,
    bodySha256: sha256(okEntry.body),
    idempotencyKey: idemOf(okEntry),
    authorizationHeaderPresent: Boolean(okEntry.headers.authorization)
  } : null,
  // The same escalation and body delivered twice must carry the same key, and
  // different escalations must not share one.
  idempotencyKeys: okRequests.map(entry => ({path: entry.path, key: idemOf(entry), bodySha256: sha256(entry.body)})),
  // The body the sink received must be exactly the body that was signed into
  // the idempotency key.
  keyMatchesBody: okEntry ? (() => {
    const expected = deriveDeliveryKey({
      escalationId: JSON.parse(okEntry.body).escalationId,
      bodyHash: sha256(okEntry.body)
    });
    return idemOf(okEntry) === expected;
  })() : null,
  bodyParsesAsSchema: okEntry ? (() => {
    try {
      const parsed = JSON.parse(okEntry.body);
      return parsed.schema === 'eternyx-channel-delivery-v1' && typeof parsed.escalationId === 'string';
    } catch {
      return false;
    }
  })() : null
};

const checks = {
  ...clientReport.checks,
  recorderSawTheRequest: okRequests.length >= 1,
  sinkBodyIntegrityHolds: observations.bodyParsesAsSchema === true && observations.keyMatchesBody === true,
  idempotencyKeyPresent: Boolean(observations.okRequest && observations.okRequest.idempotencyKey),
  // The error case was attempted exactly once at the sink: no retry.
  noRetryOn500: errorRequests.length === 1,
  // The timeout case was attempted exactly once at the sink: no retry.
  noRetryOnTimeout: slowRequests.length === 1
};

const report = {
  schema: 'eternyx-p6-stage-a-verification-b-v1',
  at: new Date().toISOString(),
  endpoint,
  recorder: {
    kind: 'local-https-recorder',
    boundTo: '127.0.0.1',
    port,
    egress: 'none — loopback only; the recorder forwards nothing and reaches no third party',
    trustAnchor: 'a CA generated for this run, in evidence/recorder-ca.crt, loaded with NODE_EXTRA_CA_CERTS',
    requestCount: recorded.length,
    modesUsed: clientReport.modesUsed
  },
  checks,
  observations
};

writeFileSync(join(OUT, 'verification-b.json'), JSON.stringify(report, null, 2) + '\n');

// The private keys existed only for the life of the recorder. They are
// destroyed here: the recorder's certificate and its CA are kept as evidence,
// the keys that signed them are not.
for (const key of [CA_KEY, SRV_KEY, join(OUT, 'recorder.csr')]) {
  try { rmSync(key); } catch { /* already gone */ }
}
writeFileSync(join(OUT, 'recorder-keys-destroyed.txt'), 'the recorder private keys were removed when the run ended\n');

console.log(JSON.stringify(report, null, 2));
