import { createHash } from 'node:crypto';
import { createSentinel } from './sentinel.mjs';
import { toolCatalog, toolInputValid } from './core.mjs';

// Policy-bound autonomy for the tool-calling agent.
//
// The agent loop already executes model-proposed tool calls under one-use
// sentinel grants. What it did not have was a way to run a multi-step
// objective without a human click per step. This module is that missing
// piece, and it is deliberately the smallest one that is still defensible:
//
//   1. A policy is reviewed once. The operator states the exact objective,
//      the exact tools, the call budget and the duration window. The review
//      hash is derived from the normalized policy, never supplied by the
//      caller, and the policy is inert until the exact typed confirmation
//      `APPROVE <hash>` is presented.
//
//   2. The policy is a budget, not a blank cheque. Every call is checked
//      against the same bounds before any grant is issued: the tool must be
//      named by the policy, the objective must match, the call budget must
//      have room and the duration window must still be open. A denied call
//      consumes nothing.
//
//   3. Each authorized call still receives its own one-use grant. The policy
//      decides *whether* a call may run unattended; the sentinel still
//      decides that *this* call, with *these* arguments, runs once and only
//      once. The agent loop keeps its binding check, so a policy can never
//      make a grant reusable.
//
//   4. Revocation and expiry are explicit. A revoked or expired policy
//      denies every subsequent call. There is no path from a model response
//      to a policy change, and no path from a policy to a tool it did not
//      name.
//
// What this does not do: it does not give the agent a filesystem, a network
// or credentials, it does not price a call in money (the call budget is the
// bound, not a cost model), and it does not survive the process. A durable,
// host-level mandate remains `src/autonomy-supervisor.mjs`.

const deny = code => { throw new Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' &&
  Object.getPrototypeOf(v) === Object.prototype &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const toolName = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v) && !v.includes('..');
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');

export const AGENT_POLICY_SCHEMA = 'eternyx-agent-policy-v1';

// The bounds a policy may carry. A policy that asks for more is refused at
// installation rather than clamped, so the reviewed hash always describes
// exactly what will run.
export const AGENT_POLICY_BOUNDS = Object.freeze({
  maxCalls: 64,
  maxDurationMs: 86400000,
  maxTools: 32
});

const POLICY_KEYS = ['policyId', 'objective', 'authorizedTools', 'maxCalls', 'maxDurationMs'];

export function normalizeAgentPolicy(policy) {
  if (!exact(policy, POLICY_KEYS)) deny('INVALID_AGENT_POLICY');
  if (!label(policy.policyId)) deny('INVALID_AGENT_POLICY');
  if (typeof policy.objective !== 'string' || !policy.objective.trim() ||
      !policy.objective.isWellFormed() || policy.objective.includes('\0') ||
      policy.objective.length > 2000) deny('INVALID_AGENT_POLICY');
  if (!Array.isArray(policy.authorizedTools) ||
      policy.authorizedTools.length < 1 ||
      policy.authorizedTools.length > AGENT_POLICY_BOUNDS.maxTools) deny('INVALID_AGENT_POLICY');
  if (!policy.authorizedTools.every(t => toolName(t))) deny('INVALID_AGENT_POLICY');
  if (new Set(policy.authorizedTools).size !== policy.authorizedTools.length) deny('INVALID_AGENT_POLICY');
  const catalog = new Set(toolCatalog().map(t => t.name));
  if (!policy.authorizedTools.every(t => catalog.has(t))) deny('AGENT_POLICY_TOOL_DENIED');
  if (!integer(policy.maxCalls, 1, AGENT_POLICY_BOUNDS.maxCalls)) deny('INVALID_AGENT_POLICY');
  if (!integer(policy.maxDurationMs, 1000, AGENT_POLICY_BOUNDS.maxDurationMs)) deny('INVALID_AGENT_POLICY');
  return Object.freeze({
    policyId: policy.policyId,
    objective: policy.objective,
    authorizedTools: Object.freeze([...policy.authorizedTools].sort()),
    maxCalls: policy.maxCalls,
    maxDurationMs: policy.maxDurationMs
  });
}

// The review hash is derived from the normalized policy, so two policies
// that differ in any bound, tool or the objective review to different hashes.
export function agentPolicyReviewHash(policy) {
  const normalized = normalizeAgentPolicy(policy);
  return hash({ schema: AGENT_POLICY_SCHEMA, policy: normalized });
}

// Install a reviewed policy. Installation does not run anything: it returns
// an authorizer that denies every call until it is approved with the exact
// typed confirmation. This mirrors the mandate install/approve split in
// src/autonomy-supervisor.mjs.
export function createPolicyBoundAuthorizer({ policy, reviewHash, confirmation, clock = Date.now, ttlMs = 60000, context } = {}) {
  if (typeof clock !== 'function') deny('INVALID_AGENT_POLICY_CLOCK');
  if (!integer(ttlMs, 1, 300000)) deny('INVALID_TTL');
  const normalized = normalizeAgentPolicy(policy);
  const derived = hash({ schema: AGENT_POLICY_SCHEMA, policy: normalized });
  if (reviewHash !== derived || confirmation !== 'APPROVE ' + derived) deny('AGENT_POLICY_APPROVAL_REQUIRED');
  const scope = context === undefined
    ? { actor: 'local-operator', tenant: 'local', resource: 'local-compute' }
    : context;
  if (!exact(scope, ['actor', 'tenant', 'resource']) ||
      !label(scope.actor) || !label(scope.tenant) ||
      scope.resource !== 'local-compute') deny('INVALID_AGENT_POLICY_SCOPE');

  const sentinel = createSentinel({ clock });
  const startedAt = clock();
  if (!Number.isSafeInteger(startedAt) || startedAt < 0) deny('INVALID_AGENT_POLICY_CLOCK');
  const expiresAt = startedAt + normalized.maxDurationMs;
  if (!Number.isSafeInteger(expiresAt)) deny('INVALID_AGENT_POLICY_CLOCK');
  const permitted = new Set(normalized.authorizedTools);

  let calls = 0;
  let grants = 0;
  let state = 'active';

  function status() {
    const now = clock();
    if (state === 'active' && (!Number.isSafeInteger(now) || now < startedAt || now >= expiresAt)) state = 'expired';
    return Object.freeze({
      policyId: normalized.policyId,
      policyHash: derived,
      objective: normalized.objective,
      authorizedTools: normalized.authorizedTools,
      maxCalls: normalized.maxCalls,
      maxDurationMs: normalized.maxDurationMs,
      startedAt,
      expiresAt,
      calls,
      grants,
      remaining: Math.max(0, normalized.maxCalls - calls),
      state
    });
  }

  function denyWith(reason, call) {
    return Object.freeze({ decision: 'denied', reason, callId: call?.id, tool: call?.name });
  }

  function authorize(call) {
    // Step 1: the call must be structurally valid and its input must satisfy
    // the tool's own validator. This runs before any budget is spent.
    if (!call || !exact(call, ['id', 'name', 'arguments'])) deny('INVALID_TOOL_CALL');
    if (!label(call.id) || typeof call.name !== 'string') deny('INVALID_TOOL_CALL');
    if (!permitted.has(call.name)) return denyWith('AGENT_POLICY_TOOL_DENIED', call);
    if (!toolInputValid(call.name, call.arguments)) return denyWith('INVALID_TOOL_INPUT', call);

    // Step 2: the policy bounds are checked before a grant is issued.
    const now = status();
    if (now.state === 'revoked') return denyWith('AGENT_POLICY_REVOKED', call);
    if (now.state === 'expired') return denyWith('AGENT_POLICY_EXPIRED', call);
    if (calls >= normalized.maxCalls) return denyWith('AGENT_POLICY_CALL_BUDGET_EXHAUSTED', call);

    // Step 3: one-use grant for exactly this call, consumed immediately.
    const mission = {
      objective: normalized.objective,
      tasks: [{ id: call.id, tool: call.name, input: call.arguments }]
    };
    let grant;
    try {
      grant = sentinel.approve(scope, mission, ttlMs);
      grants++;
    } catch (e) {
      return denyWith(e instanceof Error ? e.message : 'AUTHORIZATION_FAILED', call);
    }
    let authorization;
    try {
      authorization = sentinel.consume(scope, grant.grantId, mission);
    } catch (e) {
      return denyWith(e instanceof Error ? e.message : 'AUTHORIZATION_FAILED', call);
    }
    calls++;
    return Object.freeze({
      decision: 'approved',
      callId: call.id,
      tool: call.name,
      arguments: call.arguments,
      grantId: authorization.grantId,
      expiresAt: grant.expiresAt
    });
  }

  function revoke() {
    if (state === 'active') state = 'revoked';
    return status();
  }

  return Object.freeze({
    authorize,
    revoke,
    status,
    scope: Object.freeze({ ...scope }),
    stats: () => Object.freeze({ grants, calls, remaining: Math.max(0, normalized.maxCalls - calls), state: status().state })
  });
}
