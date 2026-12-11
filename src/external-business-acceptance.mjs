// The business acceptance with an external action.
//
// The business acceptance proved that a real piece of accounting work is
// carried, adjudicated independently, and audited — and it proved it in the
// only way it could: by refusing to touch the outside world. The stage named
// `no-external-action-and-no-hosted-model` was the point. `externalActions`
// was false, and it was false because nothing outside this machine was
// touched.
//
// That is the right way to prove a thing that touches nothing, and it is the
// wrong way to find out that the path works. The first time this system
// publishes a reconciliation to an origin, the acceptance for that path
// should already exist, and it should already be adversarial — because a
// first attempt at egress is a first attempt at every mistake egress makes:
// an origin that was never allowlisted, a path that was never reviewed, a
// credential that was never bound, a loop that never stopped, a retry that
// became a second write.
//
// So this is the same mission, the same independent adjudicator and the same
// reviewed register, with one external action added: the reconciliation
// outcome is published to an origin the operator declared, with a credential
// the operator bound, under a rate limit the operator set, after a review
// whose hash covers the exact body that goes out.
//
// The controls are the ones that matter:
//   * the publication only happens after the independent verdict says the
//     outcome is real, and an outcome that is not verified is not published;
//   * an origin that was not declared is refused;
//   * a path that was not allowlisted is refused;
//   * an action whose credential cannot be resolved is refused;
//   * an action that exceeds the rate limit is refused;
//   * an action that was not approved is refused;
//   * a repeated action returns the first receipt and issues no second
//     request, so a retry cannot become a second write;
//   * the credential itself appears in no receipt and in no audit entry.
//
// What this does not close: the transport is a fixture. The origin is a
// function that returns a canned response, so nothing left this machine and
// no real origin was contacted; `networkUsed` is false in the report and it is
// false because it is true. The rate limit is per surface instance, so it
// does not bound the origin's capacity and does not bound another surface's
// use of the same origin. The gate that holds the publication until the
// verdict is real is supplied by this module, so the surface enforces that
// the gate was consulted and not that the gate was right. And the business
// truth is still local code on the machine that made the claim.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openObjectiveQueue } from './objective-queue.mjs';
import { superviseNext } from './objective-supervisor.mjs';
import { createObjectiveVerifier } from './objective-verifier.mjs';
import { openAuditChain } from './audit-chain.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { createPrincipalAuthority } from './principal.mjs';
import { scopeFromPrincipal, canonicalMissionIdFor } from './mission-identity.mjs';
import { openCredentialStore } from './credential-store.mjs';
import { createExternalActionSurface, isExternalActionReceipt } from './external-action.mjs';
import {
  BUSINESS_CRITERIA,
  REVIEWED_REGISTER,
  businessGraph,
  createBusinessOutcomeAdjudicator,
  readRegister
} from './business-acceptance.mjs';

export const EXTERNAL_BUSINESS_SCHEMA = 'eternyx-external-business-acceptance-v1';

const deny = code => { throw Error(code); };

// The origin the operator declared.
//
// It is a loopback origin, because the transport is a fixture and the
// rehearsal must not need the world. The credential is bound to it, the
// paths are allowlisted, and the rate limit is three requests an hour: enough
// for the acceptance, bounded enough that a loop becomes a refusal rather
// than a flood. The window is an hour rather than a minute so that the limit
// is a property of the count and not of how long the machine took.
export const DECLARED_ORIGIN = Object.freeze({
  id: 'ledger-publisher',
  origin: 'http://127.0.0.1:8080',
  paths: Object.freeze(['/ledger']),
  methods: Object.freeze(['POST']),
  credentialId: 'ledger-publisher-key',
  rateLimit: Object.freeze({ max: 3, windowMs: 3600000 })
});

// The credential identifier. The value is never in this file and never in
// the report.
export const CREDENTIAL_ID = 'ledger-publisher-key';

async function stage(id, fn) {
  try {
    const detail = await fn();
    return { id, state: 'passed', detail: detail ?? null };
  } catch (error) {
    return { id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } };
  }
}

// The whole external business acceptance, in one process.
export async function runExternalBusinessAcceptance({
  dir,
  scope = { actor: 'release-operator', tenant: 'local' },
  key = randomBytes(48),
  clock = Date.now
} = {}) {
  if (typeof dir !== 'string' || dir.length === 0) deny('INVALID_ACCEPTANCE_DIR');
  if (!scope || typeof scope.actor !== 'string' || typeof scope.tenant !== 'string') deny('INVALID_ACCEPTANCE_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_ACCEPTANCE_CLOCK');

  const stages = [];
  const truth = readRegister();
  const authority = createPrincipalAuthority({ key, clock });
  const issued = authority.issue({ sub: scope.actor, tenant: scope.tenant, role: 'operator', ttlMs: 600000 });
  const missionScope = scopeFromPrincipal(authority.verify(issued.token));

  // The identity that leaves the machine.
  //
  // The operator role may read a connection but not write one, so the
  // publication is made by an identity that carries `connect.write`. The
  // capability comes from the role and never from the caller, and the surface
  // refuses the action outright when the role does not carry it.
  const egress = authority.issue({ sub: scope.actor, tenant: scope.tenant, role: 'manager', ttlMs: 600000 });

  const audit = openAuditChain(join(dir, 'external-business-audit.sqlite'), { key, clock });
  const ledger = openCostLedger(join(dir, 'external-business-ledger.sqlite'), { clock });
  const store = openObjectiveQueue(join(dir, 'external-business-queue.sqlite'), { mode: 'local-rehearsal', clock });
  const queue = store.scope(missionScope);

  // The credential.
  //
  // It is sealed into a store on disk, and the surface resolves it at the
  // moment of use. The value never reaches the manifest, the receipt or the
  // audit chain.
  const credentials = openCredentialStore(join(dir, 'external-business-credentials.json'), { mode: 'offline-rehearsal', scope: missionScope, key, clock });
  const credentialValue = 'Bearer fixture-ledger-publisher-key-value';
  credentials.put({ credentialId: CREDENTIAL_ID, name: 'authorization', value: credentialValue });

  // The transport.
  //
  // A fixture, and the request count is kept so that a replay can be shown to
  // have issued no second request.
  const requests = [];
  const fetchImpl = async request => {
    requests.push({
      url: request.url,
      method: request.method,
      authorization: request.headers.get('authorization'),
      body: await request.clone().text()
    });
    return new Response(JSON.stringify({ accepted: true, reference: 'ledger-' + requests.length }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  // The verdict gate.
  //
  // The surface will not prepare an action while this says no. The gate is
  // wired to the independent adjudicator, so a publication that is not backed
  // by a verified outcome does not happen at all.
  //
  // The gate reads the current outcome rather than the first one, because the
  // question it answers is "is the outcome that is standing right now
  // verified", not "was there ever a verified outcome".
  let published = false;
  let verdict = null;
  let currentOutcome = null;
  const gate = () => (currentOutcome && currentOutcome.state === 'verified' ? { allowed: true } : { allowed: false, reason: 'OUTCOME_NOT_VERIFIED' });

  const surface = createExternalActionSurface({
    mode: 'offline-rehearsal',
    origins: [DECLARED_ORIGIN],
    credentials,
    authority,
    audit,
    fetchImpl,
    gate,
    clock
  });

  const verifier = createObjectiveVerifier({
    mode: 'offline-rehearsal',
    scope: missionScope,
    adjudicator: createBusinessOutcomeAdjudicator({ truth }),
    maxAdjudications: 8,
    clock
  });

  let objectiveId = null;
  let missionId = null;
  let receipt = null;
  let drift = null;

  const publish = async (payload) => {
    const prepared = surface.prepare({
      token: egress.token,
      originId: DECLARED_ORIGIN.id,
      method: 'POST',
      path: '/ledger',
      body: payload
    });
    const settled = await surface.execute({
      token: egress.token,
      id: prepared.id,
      reviewHash: prepared.reviewHash,
      confirmation: 'APPROVE ' + prepared.reviewHash
    });
    return settled.result;
  };

  try {
    // 1. The mission is reviewed before it runs, as it always was.
    stages.push(await stage('intake-and-review', () => {
      const graph = businessGraph();
      const submitted = queue.submit({ eventId: 'external-business-reconciliation', priority: 2, graph });
      objectiveId = submitted.id;
      missionId = canonicalMissionIdFor(submitted.id);
      if (submitted.state !== 'awaiting_review') deny('EXTERNAL_BUSINESS_NOT_AWAITING_REVIEW');
      let refused = false;
      try {
        queue.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE wrong-hash' });
      } catch (error) {
        refused = /OBJECTIVE_APPROVAL_REQUIRED/.test(error instanceof Error ? error.message : '');
      }
      if (!refused) deny('EXTERNAL_BUSINESS_APPROVAL_NOT_REQUIRED');
      const approved = queue.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE ' + submitted.reviewHash });
      if (approved.state !== 'approved') deny('EXTERNAL_BUSINESS_NOT_APPROVED');
      ledger.openMission(missionScope, missionId, 100000);
      ledger.reserve(missionScope, missionId, 100000);
      audit.append(missionScope, 'mission.accepted', { objectiveId: submitted.id, reviewHash: submitted.reviewHash }, { missionId });
      return { objectiveId: submitted.id, missionId, tasks: graph.tasks.length };
    }));

    // 2. The mission runs, and the independent adjudicator decides.
    stages.push(await stage('the-business-mission-runs-and-is-verified', async () => {
      const settled = await superviseNext(store, missionScope, {});
      if (!settled || settled.state !== 'completed') deny('EXTERNAL_BUSINESS_MISSION_NOT_COMPLETED');
      if (settled.result.externalActions !== false) deny('EXTERNAL_BUSINESS_MISSION_MADE_AN_EXTERNAL_ACTION');
      const receipts = settled.result.tasks.map(task => task.receipt);
      const result = await verifier.verify({
        objective: businessGraph().objective,
        criteria: BUSINESS_CRITERIA.map(criterion => ({ ...criterion })),
        receipts,
        final: null
      });
      verdict = result;
      currentOutcome = result;
      if (result.state !== 'verified') deny('EXTERNAL_BUSINESS_OUTCOME_NOT_VERIFIED');
      if (result.met !== BUSINESS_CRITERIA.length) deny('EXTERNAL_BUSINESS_CRITERIA_INCOMPLETE');
      audit.append(missionScope, 'mission.verified', { objectiveId, verificationHash: result.verificationHash, met: result.met }, { missionId });
      return { state: result.state, met: result.met, notMet: result.notMet, verificationHash: result.verificationHash };
    }));

    // 3. The outcome is published to the declared origin.
    stages.push(await stage('the-verified-outcome-is-published-to-the-declared-origin', async () => {
      receipt = await publish({
        missionId,
        objective: businessGraph().objective,
        total: truth.total,
        invoices: truth.invoices,
        verificationHash: verdict.verificationHash
      });
      published = true;
      if (!isExternalActionReceipt(receipt)) deny('EXTERNAL_ACTION_RECEIPT_MALFORMED');
      if (receipt.externalActions !== true) deny('EXTERNAL_ACTION_RECEIPT_NOT_EXTERNAL');
      if (receipt.originId !== DECLARED_ORIGIN.id) deny('EXTERNAL_ACTION_ORIGIN_MISMATCH');
      if (!/^[0-9a-f]{64}$/.test(receipt.idempotencyKey)) deny('EXTERNAL_ACTION_KEY_MISSING');
      if (receipt.credentialId !== CREDENTIAL_ID) deny('EXTERNAL_ACTION_CREDENTIAL_MISSING');
      if (receipt.status !== 200) deny('EXTERNAL_ACTION_STATUS');
      // The request carried the credential.
      if (requests.length !== 1) deny('EXTERNAL_ACTION_REQUEST_COUNT');
      if (requests[0].authorization !== credentialValue) deny('EXTERNAL_ACTION_CREDENTIAL_NOT_SENT');
      // And the credential itself appears in no receipt and in no audit entry.
      const serialised = JSON.stringify(receipt);
      if (serialised.includes(credentialValue)) deny('EXTERNAL_ACTION_CREDENTIAL_LEAKED');
      return {
        actionId: receipt.actionId,
        idempotencyKey: receipt.idempotencyKey,
        status: receipt.status,
        responseHash: receipt.responseHash,
        resultHash: receipt.resultHash,
        credentialId: receipt.credentialId
      };
    }));

    // 4. Every action is on the audit chain.
    stages.push(await stage('every-external-action-is-on-the-audit-chain', () => {
      const events = audit.entries(missionScope, 100).map(entry => entry.event);
      if (!events.includes('external.action.requested')) deny('EXTERNAL_ACTION_NOT_AUDITED');
      if (!events.includes('external.action.completed')) deny('EXTERNAL_ACTION_NOT_AUDITED');
      const entries = audit.entries(missionScope, 100);
      for (const entry of entries) {
        if (JSON.stringify(entry).includes(credentialValue)) deny('EXTERNAL_ACTION_CREDENTIAL_LEAKED');
      }
      const chain = audit.verify();
      if (!chain.valid) deny('EXTERNAL_BUSINESS_AUDIT_INVALID');
      return { entries: chain.entries, requested: events.filter(event => event === 'external.action.requested').length };
    }));

    // 5. An origin that was not declared is refused.
    stages.push(await stage('an-undeclared-origin-is-refused', () => {
      let refused = false;
      try {
        surface.prepare({ token: egress.token, originId: 'somewhere-else', method: 'POST', path: '/ledger', body: { total: truth.total } });
      } catch (error) {
        refused = /EXTERNAL_ORIGIN_DENIED/.test(error instanceof Error ? error.message : '');
      }
      if (!refused) deny('EXTERNAL_UNDECLARED_ORIGIN_ACCEPTED');
      if (requests.length !== 1) deny('EXTERNAL_ACTION_REQUEST_COUNT');
      return { reason: 'EXTERNAL_ORIGIN_DENIED' };
    }));

    // 6. A path that was not allowlisted is refused.
    stages.push(await stage('an-undeclared-path-is-refused', () => {
      let refused = false;
      try {
        surface.prepare({ token: egress.token, originId: DECLARED_ORIGIN.id, method: 'POST', path: '/ledger/secrets', body: { total: truth.total } });
      } catch (error) {
        refused = /EXTERNAL_PATH_DENIED/.test(error instanceof Error ? error.message : '');
      }
      if (!refused) deny('EXTERNAL_UNDECLARED_PATH_ACCEPTED');
      return { reason: 'EXTERNAL_PATH_DENIED' };
    }));

    // 7. An action that was not approved is refused.
    stages.push(await stage('an-unapproved-action-is-refused', async () => {
      const prepared = surface.prepare({
        token: egress.token,
        originId: DECLARED_ORIGIN.id,
        method: 'POST',
        path: '/ledger',
        body: { missionId, total: truth.total, invoices: truth.invoices, verificationHash: verdict.verificationHash }
      });
      let refused = false;
      try {
        await surface.execute({ token: egress.token, id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'not-the-phrase' });
      } catch (error) {
        refused = /EXTERNAL_APPROVAL_REQUIRED/.test(error instanceof Error ? error.message : '');
      }
      if (!refused) deny('EXTERNAL_UNAPPROVED_ACTION_EXECUTED');
      if (requests.length !== 1) deny('EXTERNAL_ACTION_REQUEST_COUNT');
      return { reason: 'EXTERNAL_APPROVAL_REQUIRED' };
    }));

    // 8. A repeated action returns the first receipt and issues no second
    //    request.
    stages.push(await stage('a-repeated-action-returns-the-first-receipt', async () => {
      const body = { missionId, total: truth.total, invoices: truth.invoices, verificationHash: verdict.verificationHash };
      const first = surface.prepare({ token: egress.token, originId: DECLARED_ORIGIN.id, method: 'POST', path: '/ledger', body });
      const again = surface.prepare({ token: egress.token, originId: DECLARED_ORIGIN.id, method: 'POST', path: '/ledger', body });
      if (again.id !== first.id) deny('EXTERNAL_ACTION_KEY_NOT_STABLE');
      const settled = await surface.execute({
        token: egress.token,
        id: first.id,
        reviewHash: first.reviewHash,
        confirmation: 'APPROVE ' + first.reviewHash
      });
      const replayed = await surface.execute({
        token: egress.token,
        id: first.id,
        reviewHash: first.reviewHash,
        confirmation: 'APPROVE ' + first.reviewHash
      });
      if (replayed.result.idempotencyKey !== settled.result.idempotencyKey) deny('EXTERNAL_ACTION_REPLAY_CHANGED_THE_KEY');
      if (replayed.result.responseHash !== settled.result.responseHash) deny('EXTERNAL_ACTION_REPLAY_CHANGED_THE_RECEIPT');
      // Two requests in total: the publication and this one. The replay sent
      // nothing.
      if (requests.length !== 2) deny('EXTERNAL_ACTION_REQUEST_COUNT');
      return { requests: requests.length, idempotencyKey: settled.result.idempotencyKey };
    }));

    // 9. The rate limit refuses the action that exceeds it.
    stages.push(await stage('the-rate-limit-refuses-the-action-that-exceeds-it', async () => {
      const before = requests.length;
      let refused = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const body = { attempt };
        const prepared = surface.prepare({ token: egress.token, originId: DECLARED_ORIGIN.id, method: 'POST', path: '/ledger', body });
        try {
          await surface.execute({ token: egress.token, id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE ' + prepared.reviewHash });
        } catch (error) {
          refused = error instanceof Error ? error.message : String(error);
          break;
        }
      }
      if (refused !== 'EXTERNAL_RATE_LIMITED') deny('EXTERNAL_RATE_LIMIT_NOT_ENFORCED');
      // The refused action sent nothing: the limit is on the requests that
      // left, and the refusal cost the caller nothing.
      if (requests.length !== before + 1) deny('EXTERNAL_ACTION_REQUEST_COUNT');
      return { reason: refused, requests: requests.length, limit: DECLARED_ORIGIN.rateLimit.max };
    }));

    // 10. A credential that cannot be resolved is refused.
    stages.push(await stage('an-action-without-a-resolvable-credential-is-refused', async () => {
      const origin = { ...DECLARED_ORIGIN, id: 'unbound-publisher', credentialId: 'a-credential-that-does-not-exist' };
      const unbound = createExternalActionSurface({
        mode: 'offline-rehearsal',
        origins: [origin],
        credentials,
        authority,
        audit,
        fetchImpl,
        clock
      });
      const prepared = unbound.prepare({ token: egress.token, originId: origin.id, method: 'POST', path: '/ledger', body: { total: truth.total } });
      let refused = false;
      try {
        await unbound.execute({ token: egress.token, id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE ' + prepared.reviewHash });
      } catch (error) {
        refused = /EXTERNAL_CREDENTIAL_REQUIRED/.test(error instanceof Error ? error.message : '');
      }
      if (!refused) deny('EXTERNAL_UNBOUND_CREDENTIAL_ACCEPTED');
      return { reason: 'EXTERNAL_CREDENTIAL_REQUIRED' };
    }));

    // 11. The drift control: an outcome that is not real is not published.
    stages.push(await stage('an-unverified-outcome-is-not-published', async () => {
      const drifted = REVIEWED_REGISTER.map((entry, index) => index === 3 ? { ...entry, amount: entry.amount - 10 } : { ...entry });
      const graph = businessGraph(drifted);
      const submitted = queue.submit({ eventId: 'external-business-drift', priority: 2, graph });
      queue.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE ' + submitted.reviewHash });
      const settled = await superviseNext(store, missionScope, {});
      if (!settled || settled.state !== 'completed') deny('EXTERNAL_BUSINESS_MISSION_NOT_COMPLETED');
      const result = await verifier.verify({
        objective: graph.objective,
        criteria: BUSINESS_CRITERIA.map(criterion => ({ ...criterion })),
        receipts: settled.result.tasks.map(task => task.receipt),
        final: null
      });
      drift = result;
      if (result.state !== 'not_verified') deny('EXTERNAL_BUSINESS_DRIFT_NOT_CAUGHT');
      if (result.reason !== 'CRITERION_NOT_MET') deny('EXTERNAL_BUSINESS_DRIFT_REASON');
      // The outcome that is standing now is the drifted one, and the gate
      // refuses while the outcome is not verified, so the drifted outcome
      // cannot be published.
      currentOutcome = result;
      const before = requests.length;
      let refused = false;
      try {
        surface.prepare({ token: egress.token, originId: DECLARED_ORIGIN.id, method: 'POST', path: '/ledger', body: { missionId, total: truth.total } });
      } catch (error) {
        refused = /EXTERNAL_GATE_REFUSED/.test(error instanceof Error ? error.message : '');
      }
      if (!refused) deny('EXTERNAL_BUSINESS_UNVERIFIED_OUTCOME_PUBLISHED');
      if (requests.length !== before) deny('EXTERNAL_ACTION_REQUEST_COUNT');
      return { state: result.state, reason: result.reason, notMet: result.notMet, published: false };
    }));

    // 12. What was and was not exercised.
    stages.push(await stage('the-report-names-what-was-and-was-not-exercised', () => {
      const stats = surface.stats();
      const books = ledger.state(missionScope, missionId);
      if (books.settledMicro !== 0) deny('EXTERNAL_BUSINESS_UNEXPECTED_SPEND');
      if (!published) deny('EXTERNAL_BUSINESS_NOTHING_WAS_PUBLISHED');
      return {
        externalActions: true,
        networkUsed: false,
        hostedVerified: false,
        modelCalls: 0,
        requests: stats.requests,
        receipts: stats.receipts,
        credentialStore: credentials.verify()
      };
    }));
  } finally {
    try { store.close(); } catch { /* a live claim keeps the store open */ }
    try { ledger.close(); } catch { /* already closed */ }
    try { authority.close(); } catch { /* already closed */ }
    try { credentials.close(); } catch { /* already closed */ }
    audit.close();
  }

  const failed = stages.filter(entry => entry.state !== 'passed');
  return {
    schema: EXTERNAL_BUSINESS_SCHEMA,
    passed: failed.length === 0,
    stages,
    evidence: {
      objectiveId,
      missionId,
      tasks: 8,
      declaredOrigin: { id: DECLARED_ORIGIN.id, origin: DECLARED_ORIGIN.origin, paths: [...DECLARED_ORIGIN.paths], methods: [...DECLARED_ORIGIN.methods], rateLimit: { ...DECLARED_ORIGIN.rateLimit } },
      action: receipt ? {
        actionId: receipt.actionId,
        idempotencyKey: receipt.idempotencyKey,
        originId: receipt.originId,
        method: receipt.method,
        path: receipt.path,
        credentialId: receipt.credentialId,
        status: receipt.status,
        responseHash: receipt.responseHash,
        resultHash: receipt.resultHash
      } : null,
      verdict: verdict ? { state: verdict.state, met: verdict.met, notMet: verdict.notMet, verificationHash: verdict.verificationHash } : null,
      driftControl: drift ? { state: drift.state, reason: drift.reason, notMet: drift.notMet } : null,
      externalActions: true,
      networkUsed: false,
      hostedVerified: false,
      modelCalls: 0
    }
  };
}

// The operator-facing entry point.
export async function acceptExternalBusinessMissionEndToEnd({ dir, scope = { actor: 'release-operator', tenant: 'local' }, keep = false } = {}) {
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-external-business-acceptance-'));
  try {
    const acceptance = await runExternalBusinessAcceptance({ dir: root, scope });
    return {
      schema: 'eternyx-external-business-acceptance-report-v1',
      state: acceptance.passed ? 'passed' : 'failed',
      acceptance,
      externalActions: true,
      networkUsed: false,
      hostedVerified: false
    };
  } finally {
    if (!keep && dir === undefined) rmSync(root, { recursive: true, force: true });
  }
}
