import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentLoop } from '../src/agent-loop.mjs';
import {
  agentPolicyReviewHash,
  createPolicyBoundAuthorizer,
  normalizeAgentPolicy,
  AGENT_POLICY_BOUNDS
} from '../src/agent-policy.mjs';

const policy = (over = {}) => ({
  policyId: 'ops-sum',
  objective: 'Add two lists',
  authorizedTools: ['math.sum'],
  maxCalls: 3,
  maxDurationMs: 60000,
  ...over
});
const approved = (p = policy(), over = {}) => {
  const reviewHash = agentPolicyReviewHash(p);
  return createPolicyBoundAuthorizer({ policy: p, reviewHash, confirmation: 'APPROVE ' + reviewHash, ...over });
};
const call = (id = 'a', values = [1, 2]) => ({ id, name: 'math.sum', arguments: { values } });

test('a policy is inert until the exact typed confirmation is presented', () => {
  const p = policy();
  const reviewHash = agentPolicyReviewHash(p);
  assert.throws(() => createPolicyBoundAuthorizer({ policy: p, reviewHash, confirmation: 'APPROVE' }), /AGENT_POLICY_APPROVAL_REQUIRED/);
  assert.throws(() => createPolicyBoundAuthorizer({ policy: p, reviewHash, confirmation: 'APPROVE ' + '0'.repeat(64) }), /AGENT_POLICY_APPROVAL_REQUIRED/);
  assert.throws(() => createPolicyBoundAuthorizer({ policy: p, reviewHash: '0'.repeat(64), confirmation: 'APPROVE ' + '0'.repeat(64) }), /AGENT_POLICY_APPROVAL_REQUIRED/);
  assert.equal(approved(p).status().state, 'active');
});

test('the review hash is derived from every bound and is order-insensitive for tools', () => {
  const a = agentPolicyReviewHash(policy({ authorizedTools: ['math.sum', 'text.stats'] }));
  const b = agentPolicyReviewHash(policy({ authorizedTools: ['text.stats', 'math.sum'] }));
  assert.equal(a, b);
  assert.notEqual(a, agentPolicyReviewHash(policy({ maxCalls: 4 })));
  assert.notEqual(a, agentPolicyReviewHash(policy({ maxDurationMs: 60001 })));
  assert.notEqual(a, agentPolicyReviewHash(policy({ objective: 'Add three lists' })));
});

test('a call the policy does not name is denied and consumes no budget', () => {
  const authorizer = approved();
  const decision = authorizer.authorize({ id: 'a', name: 'text.stats', arguments: { text: 'hi' } });
  assert.equal(decision.decision, 'denied');
  assert.equal(decision.reason, 'AGENT_POLICY_TOOL_DENIED');
  assert.equal(authorizer.status().calls, 0);
  assert.equal(authorizer.status().grants, 0);
});

test('invalid tool input is denied before a grant is issued', () => {
  const authorizer = approved();
  const decision = authorizer.authorize({ id: 'a', name: 'math.sum', arguments: { values: 'not-an-array' } });
  assert.equal(decision.reason, 'INVALID_TOOL_INPUT');
  assert.equal(authorizer.status().calls, 0);
});

test('every authorized call receives its own one-use grant', () => {
  const authorizer = approved();
  const first = authorizer.authorize(call('a'));
  const second = authorizer.authorize(call('b', [5, 6]));
  assert.equal(first.decision, 'approved');
  assert.equal(second.decision, 'approved');
  assert.notEqual(first.grantId, second.grantId);
  assert.match(first.grantId, /^[0-9a-f-]{36}$/);
  assert.equal(authorizer.status().calls, 2);
  assert.equal(authorizer.status().grants, 2);
  assert.equal(authorizer.status().remaining, 1);
});

test('the call budget is a hard ceiling and a denied call does not spend it', () => {
  const authorizer = approved(policy({ maxCalls: 1 }));
  assert.equal(authorizer.authorize(call('a')).decision, 'approved');
  const denied = authorizer.authorize(call('b'));
  assert.equal(denied.reason, 'AGENT_POLICY_CALL_BUDGET_EXHAUSTED');
  assert.equal(authorizer.status().calls, 1);
  assert.equal(authorizer.status().remaining, 0);
});

test('the duration window closes every later call', () => {
  let time = 1000;
  const authorizer = approved(policy({ maxDurationMs: 5000 }), { clock: () => time });
  assert.equal(authorizer.authorize(call('a')).decision, 'approved');
  time = 5999;
  assert.equal(authorizer.authorize(call('b')).decision, 'approved');
  time = 6000;
  assert.equal(authorizer.authorize(call('c')).reason, 'AGENT_POLICY_EXPIRED');
  assert.equal(authorizer.status().state, 'expired');
});

test('revocation closes the policy immediately', () => {
  const authorizer = approved();
  assert.equal(authorizer.authorize(call('a')).decision, 'approved');
  authorizer.revoke();
  assert.equal(authorizer.authorize(call('b')).reason, 'AGENT_POLICY_REVOKED');
  assert.equal(authorizer.status().state, 'revoked');
});

test('a clock that rolls back is refused rather than extending the window', () => {
  let time = 1000;
  const authorizer = approved(policy(), { clock: () => time });
  time = 999;
  assert.equal(authorizer.authorize(call('a')).reason, 'AGENT_POLICY_EXPIRED');
});

test('invalid policies are refused at installation', () => {
  for (const bad of [
    policy({ policyId: '' }),
    policy({ objective: '' }),
    policy({ authorizedTools: [] }),
    policy({ authorizedTools: ['shell.exec'] }),
    policy({ authorizedTools: ['math.sum', 'math.sum'] }),
    policy({ maxCalls: 0 }),
    policy({ maxCalls: AGENT_POLICY_BOUNDS.maxCalls + 1 }),
    policy({ maxDurationMs: 999 }),
    policy({ maxDurationMs: AGENT_POLICY_BOUNDS.maxDurationMs + 1 }),
    { ...policy(), extra: true }
  ]) assert.throws(() => normalizeAgentPolicy(bad), /INVALID_AGENT_POLICY|AGENT_POLICY_TOOL_DENIED/);
});

test('the agent loop runs a multi-call objective unattended under one policy', async () => {
  const turn = (...calls) => ({ text: null, toolCalls: calls });
  const responses = [
    turn(call('a', [1, 2]), call('b', [3, 4])),
    turn(call('c', [5, 6])),
    { text: 'Total 21', toolCalls: [] }
  ];
  let index = 0;
  const transport = { async complete() { return responses[index++]; } };
  const authorizer = approved(policy({ maxCalls: 3 }));
  const loop = createAgentLoop({ transport, authorizer, maxSteps: 4, maxCalls: 8 });
  const result = await loop.run('Add two lists');
  assert.equal(result.status, 'completed');
  assert.equal(result.receipts.length, 3);
  assert.equal(result.refusals.length, 0);
  assert.equal(authorizer.status().calls, 3);
  assert.equal(authorizer.status().remaining, 0);
});

test('a priced policy refuses a call that would exceed its money ceiling', () => {
  const p = policy({ costPerCallMicro: 400, maxCostMicro: 1000 });
  const authorizer = approved(p);
  assert.equal(authorizer.authorize(call('a')).decision, 'approved');
  assert.equal(authorizer.authorize(call('b')).decision, 'approved');
  const third = authorizer.authorize(call('c'));
  assert.equal(third.reason, 'AGENT_POLICY_COST_BUDGET_EXHAUSTED');
  assert.equal(authorizer.status().costMicro, 800);
  assert.equal(authorizer.status().costRemainingMicro, 200);
});

test('an unpriced policy spends no money and reports a zero cost budget', () => {
  const authorizer = approved();
  assert.equal(authorizer.authorize(call('a')).decision, 'approved');
  assert.equal(authorizer.status().costMicro, 0);
  assert.equal(authorizer.status().maxCostMicro, 0);
});

test('a priced policy without a sufficient ceiling is refused at installation', () => {
  assert.throws(() => normalizeAgentPolicy(policy({ costPerCallMicro: 100, maxCostMicro: 50 })), /INVALID_AGENT_POLICY/);
  assert.throws(() => normalizeAgentPolicy(policy({ costPerCallMicro: -1, maxCostMicro: 100 })), /INVALID_AGENT_POLICY/);
  assert.throws(() => normalizeAgentPolicy(policy({ costPerCallMicro: 1 })), /INVALID_AGENT_POLICY/);
});

test('the money bound is part of the reviewed hash', () => {
  const base = policy();
  const priced = policy({ costPerCallMicro: 100, maxCostMicro: 1000 });
  assert.notEqual(agentPolicyReviewHash(base), agentPolicyReviewHash(priced));
});
