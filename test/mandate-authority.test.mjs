import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMandateAuthorityServer } from '../src/mandate-authority.mjs';
import { openMandateAuthorityClient } from '../src/mandate-authority-client.mjs';
import { createPrincipalAuthority } from '../src/principal.mjs';
import { createPartitionProxy } from '../src/partition-proxy.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const scope = { actor: 'authority-operator', tenant: 'local' };
const CLOCK = 1700000000000;
const EXPIRES = CLOCK + 600000;
const mandateId = 'authority-mandate';
const manifestHash = sha('approved-manifest');
const KEY = Buffer.alloc(32, 7);

function issue(principals, sub, role = 'specialist', tenant = scope.tenant) {
  return principals.issue({ sub, tenant, role, ttlMs: 3600000 }).token;
}

async function withAuthority(fn, { clock = () => CLOCK } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-mandate-authority-'));
  const principals = createPrincipalAuthority({ key: KEY, clock });
  const tokens = { 'host-a': issue(principals, 'host-a'), 'host-b': issue(principals, 'host-b') };
  const server = createMandateAuthorityServer({ ledgerPath: join(root, 'authority.db'), scope, clock, maxSlots: 16, principals });
  const port = await server.listen();
  const client = openMandateAuthorityClient({ url: `http://127.0.0.1:${port}`, token: tokens['host-a'] });
  const hostB = openMandateAuthorityClient({ url: `http://127.0.0.1:${port}`, token: tokens['host-b'] });
  try { return await fn({ server, client, hostB, port, root, principals, tokens }); }
  finally { await server.close(); principals.close(); rmSync(root, { recursive: true, force: true }); }
}

function install(client) {
  return client.installMandate({ mandateId, manifestHash, level: 4, maxSlots: 2, expiresAt: EXPIRES });
}

const NONCE = 'a'.repeat(32);

async function rawCall(port, body, token = null) {
  const headers = { 'Content-Type': 'application/json', 'X-Authority-Nonce': NONCE };
  if (token !== null) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(`http://127.0.0.1:${port}/call`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

async function rawGet(port, path, token = null) {
  const headers = { 'X-Authority-Nonce': NONCE };
  if (token !== null) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'GET', headers });
  return { status: response.status, body: await response.json() };
}

test('the remote ledger exposes the mandate ledger contract over a socket', async () => {
  await withAuthority(async ({ client, server }) => {
    assert.deepEqual(await install(client), {
      mandateId, manifestHash, level: 4, maxSlots: 2, state: 'installed', installedAt: CLOCK, expiresAt: EXPIRES
    });
    await client.registerHost({ hostId: 'host-a' });

    const grant = await client.claim({ mandateId, hostId: 'host-a', ttlMs: 60000 });
    assert.equal(grant.fence, 1);
    assert.equal(grant.slot, 0);

    const bodyHash = sha('action-body');
    const reserved = await client.reserveAction({ mandateId, hostId: 'host-a', fence: grant.fence, kind: 'execute', target: 'item-1', bodyHash });
    assert.equal(reserved.reserved, true);

    const duplicate = await client.reserveAction({ mandateId, hostId: 'host-a', fence: grant.fence, kind: 'execute', target: 'item-1', bodyHash });
    assert.equal(duplicate.reserved, false);
    assert.equal(duplicate.reason, 'DUPLICATE_ACTION');

    const settled = await client.settleAction({ actionKey: reserved.action.actionKey, hostId: 'host-a', fence: grant.fence, resultHash: sha('result') });
    assert.equal(settled.state, 'settled');

    assert.equal((await client.actions(mandateId)).length, 1);
    assert.equal((await client.grants(mandateId)).length, 1);
    assert.equal((await client.mandates()).length, 1);
    assert.equal((await client.hosts())[0].hostId, 'host-a');

    const verification = await client.verify();
    assert.equal(verification.valid, true);
    assert.equal(server.authority.verify().valid, true);

    const kinds = (await client.events(100)).map(event => event.kind);
    assert.ok(kinds.includes('action.reserved'));
    assert.ok(kinds.includes('action.duplicate'));
    assert.ok(kinds.includes('action.settled'));
  });
});

test('a grant that was replaced is refused its old fence', async () => {
  await withAuthority(async ({ client }) => {
    await install(client);
    await client.registerHost({ hostId: 'host-a' });

    const first = await client.claim({ mandateId, hostId: 'host-a', ttlMs: 60000 });
    await client.release({ mandateId, hostId: 'host-a', fence: first.fence });
    const second = await client.claim({ mandateId, hostId: 'host-a', ttlMs: 60000 });
    assert.ok(second.fence > first.fence);

    await assert.rejects(
      () => client.reserveAction({ mandateId, hostId: 'host-a', fence: first.fence, kind: 'execute', target: 'item-1', bodyHash: sha('b') }),
      /FENCE_STALE/
    );
  });
});

test('a severed proxy makes every call fail closed and a restored link works', async () => {
  await withAuthority(async ({ port, tokens }) => {
    const proxy = createPartitionProxy({ targetPort: port });
    const proxyPort = await proxy.listen();
    const hostA = openMandateAuthorityClient({ url: `http://127.0.0.1:${proxyPort}`, token: tokens['host-a'], timeoutMs: 1000 });
    const hostB = openMandateAuthorityClient({ url: `http://127.0.0.1:${proxyPort}`, token: tokens['host-b'], timeoutMs: 1000 });
    try {
      await hostA.registerHost({ hostId: 'host-a' });
      assert.equal((await hostA.hosts())[0].hostId, 'host-a');

      proxy.sever();
      await assert.rejects(() => hostA.registerHost({ hostId: 'host-a' }), /MANDATE_AUTHORITY_UNREACHABLE/);
      await assert.rejects(() => hostA.verify(), /MANDATE_AUTHORITY_UNREACHABLE/);

      proxy.restore();
      await hostB.registerHost({ hostId: 'host-b' });
      assert.equal((await hostA.hosts()).length, 2);
    } finally {
      await proxy.close();
    }
  });
});

test('the authority refuses an unknown operation and a malformed request', async () => {
  await withAuthority(async ({ port, tokens }) => {
    const unknown = await rawCall(port, { op: 'no-such-operation', args: {} }, tokens['host-a']);
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, 'UNKNOWN_AUTHORITY_OP');

    const malformed = await rawCall(port, { op: 'claim', args: { hostId: 'host-a' } }, tokens['host-a']);
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.error, 'INVALID_CLAIM_REQUEST');

    const missing = await rawCall(port, { args: {} }, tokens['host-a']);
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, 'INVALID_AUTHORITY_REQUEST');
  });
});

test('every caller must present a valid signed principal for its own host', async () => {
  await withAuthority(async ({ port, principals, tokens }) => {
    // No token at all.
    const anonymous = await rawCall(port, { op: 'claim', args: { mandateId, hostId: 'host-a', ttlMs: 60000 } });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error, 'AUTHORITY_UNAUTHENTICATED');

    // A forged token.
    const forged = await rawCall(port, { op: 'claim', args: { mandateId, hostId: 'host-a', ttlMs: 60000 } }, 'v1.forged.signature');
    assert.equal(forged.status, 401);
    assert.equal(forged.body.error, 'AUTHORITY_UNAUTHENTICATED');

    // A valid token cannot claim another host's identity.
    const crossHost = await rawCall(port, { op: 'claim', args: { mandateId, hostId: 'host-b', ttlMs: 60000 } }, tokens['host-a']);
    assert.equal(crossHost.status, 403);
    assert.equal(crossHost.body.error, 'AUTHORITY_HOST_MISMATCH');

    // A valid principal of another tenant is refused.
    const otherTenant = issue(principals, 'host-a', 'specialist', 'elsewhere');
    const wrongTenant = await rawCall(port, { op: 'claim', args: { mandateId, hostId: 'host-a', ttlMs: 60000 } }, otherTenant);
    assert.equal(wrongTenant.status, 403);
    assert.equal(wrongTenant.body.error, 'AUTHORITY_TENANT_MISMATCH');

    // A valid principal whose role lacks the execution capability is refused.
    const observer = issue(principals, 'observer-host', 'observer');
    const noCapability = await rawCall(port, { op: 'claim', args: { mandateId, hostId: 'observer-host', ttlMs: 60000 } }, observer);
    assert.equal(noCapability.status, 403);
    assert.equal(noCapability.body.error, 'CAPABILITY_DENIED');

    // The read surface is behind the same gate.
    const read = await rawGet(port, '/verify');
    assert.equal(read.status, 401);
    assert.equal(read.body.error, 'AUTHORITY_UNAUTHENTICATED');

    // Liveness is the one thing a caller may ask without proving who it is.
    const health = await rawGet(port, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.authenticated, true);
  });
});

test('the authority refuses to open without a principal authority', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-mandate-authority-'));
  try {
    assert.throws(() => createMandateAuthorityServer({ ledgerPath: join(root, 'authority.db'), scope }), /AUTHORITY_PRINCIPALS_REQUIRED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the client refuses a URL that is not an authority and a malformed token', () => {
  assert.throws(() => openMandateAuthorityClient({ url: 'not-a-url' }), /INVALID_AUTHORITY_URL/);
  assert.throws(() => openMandateAuthorityClient({ url: 'ftp://127.0.0.1:1' }), /INVALID_AUTHORITY_URL/);
  assert.throws(() => openMandateAuthorityClient({ url: 'http://127.0.0.1:1', token: 'short' }), /INVALID_AUTHORITY_TOKEN/);
  assert.throws(() => openMandateAuthorityClient({ url: 'http://127.0.0.1:1', authorityKey: Buffer.alloc(16) }), /INVALID_AUTHORITY_RESPONSE_KEY/);
});

test('the authority signs every response and a client with the key refuses an impostor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-mandate-authority-'));
  const responseKey = Buffer.alloc(32, 9);
  const wrongKey = Buffer.alloc(32, 10);
  const principals = createPrincipalAuthority({ key: KEY, clock: () => CLOCK });
  const token = issue(principals, 'host-a');
  const server = createMandateAuthorityServer({ ledgerPath: join(root, 'authority.db'), scope, clock: () => CLOCK, maxSlots: 16, principals, responseKey });
  const port = await server.listen();
  try {
    assert.equal(server.responseSigned, true);
    const client = openMandateAuthorityClient({ url: `http://127.0.0.1:${port}`, token, authorityKey: responseKey });
    await install(client);
    await client.registerHost({ hostId: 'host-a' });
    assert.equal((await client.hosts())[0].hostId, 'host-a');

    // A client with the wrong key refuses a genuine response rather than
    // trusting a body it cannot verify.
    const wrong = openMandateAuthorityClient({ url: `http://127.0.0.1:${port}`, token, authorityKey: wrongKey });
    await assert.rejects(() => wrong.hosts(), /MANDATE_AUTHORITY_UNVERIFIED/);

    // A request without a nonce cannot be answered with a signature.
    const noNonce = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(noNonce.status, 400);
    assert.equal((await noNonce.json()).error, 'AUTHORITY_NONCE_REQUIRED');

    // A rogue server that answers with a plausible body but cannot sign is
    // refused before the client trusts a byte.
    const rogue = createServer((req, res) => {
      const payload = JSON.stringify({ result: [] });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
    await new Promise((resolve, reject) => { rogue.once('error', reject); rogue.listen(0, '127.0.0.1', resolve); });
    try {
      const rogueClient = openMandateAuthorityClient({ url: `http://127.0.0.1:${rogue.address().port}`, token, authorityKey: responseKey });
      await assert.rejects(() => rogueClient.hosts(), /MANDATE_AUTHORITY_UNVERIFIED/);
    } finally {
      await new Promise(resolve => rogue.close(resolve));
    }
  } finally {
    await server.close();
    principals.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the authority refuses an invalid response key', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-mandate-authority-'));
  const principals = createPrincipalAuthority({ key: KEY, clock: () => CLOCK });
  try {
    assert.throws(() => createMandateAuthorityServer({ ledgerPath: join(root, 'authority.db'), scope, principals, responseKey: Buffer.alloc(8) }), /INVALID_AUTHORITY_RESPONSE_KEY/);
  } finally {
    principals.close();
    rmSync(root, { recursive: true, force: true });
  }
});