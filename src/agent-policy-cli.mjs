import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { agentPolicyReviewHash, createPolicyBoundAuthorizer, normalizeAgentPolicy } from './agent-policy.mjs';
import { openAgentPolicyStore } from './agent-policy-store.mjs';
import { openCostLedger } from './cost-ledger.mjs';

// Operator tooling for reviewed agent policies.
//
// The agent CLI accepts a policy through ETERNYX_AGENT_POLICY_PATH (in
// process) or ETERNYX_AGENT_POLICY_STORE (durable). This CLI does not run the
// agent: it lets an operator read the exact normalized policy, print the
// derived review hash and the typed confirmation that approves it, and
// install, approve, inspect, revoke and verify a durable policy store.
const deny = code => { throw new Error(code); };

function parse(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) deny('INVALID_ARGUMENT');
    const key = arg.slice(2);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) deny('INVALID_ARGUMENT');
    options[key] = value;
    i++;
  }
  return { command, options };
}

function readPolicy(path) {
  if (!path || !isAbsolute(path) || path.includes('\0')) deny('INVALID_AGENT_POLICY_PATH');
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { deny('INVALID_AGENT_POLICY'); }
}

function openStore(options) {
  if (!options.store) deny('INVALID_POLICY_STORE_PATH');
  // A priced policy may be bound to the authoritative cost ledger so the
  // money ceiling is opened, charged and settled there rather than only
  // counted. The binding is opt-in through a path, like every other store.
  const ledgerPath = options['cost-ledger'] || process.env.ETERNYX_POLICY_COST_LEDGER || null;
  let costLedger = null;
  if (ledgerPath) {
    if (!isAbsolute(ledgerPath) || ledgerPath.includes('\0')) deny('INVALID_COST_LEDGER_PATH');
    costLedger = openCostLedger(ledgerPath);
  }
  return openAgentPolicyStore(options.store, {
    mode: 'local-rehearsal',
    scope: {
      actor: process.env.ETERNYX_POLICY_SCOPE_ACTOR || 'local-operator',
      tenant: process.env.ETERNYX_POLICY_SCOPE_TENANT || 'local'
    },
    costLedger
  });
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const { command, options } = parse(process.argv.slice(2));

  if (command === 'review') {
    const policy = readPolicy(options.policy);
    const normalized = normalizeAgentPolicy(policy);
    const reviewHash = agentPolicyReviewHash(policy);
    print({ policy: normalized, reviewHash, confirmation: 'APPROVE ' + reviewHash });
    return;
  }
  if (command === 'check') {
    const policy = readPolicy(options.policy);
    const reviewHash = agentPolicyReviewHash(policy);
    const authorizer = createPolicyBoundAuthorizer({ policy, reviewHash, confirmation: options.confirmation });
    print({ ok: true, reviewHash, policy: authorizer.status() });
    return;
  }

  if (command === 'install') {
    const store = openStore(options);
    try { print(store.install({ policy: readPolicy(options.policy) })); }
    finally { store.close(); }
    return;
  }
  if (command === 'approve') {
    const store = openStore(options);
    try {
      print(store.approve({ id: options.id, reviewHash: options['review-hash'], confirmation: options.confirmation }));
    } finally { store.close(); }
    return;
  }
  if (command === 'revoke') {
    const store = openStore(options);
    try { print(store.revoke(options.id)); }
    finally { store.close(); }
    return;
  }
  if (command === 'status') {
    const store = openStore(options);
    try { print(store.status()); }
    finally { store.close(); }
    return;
  }
  if (command === 'events') {
    const store = openStore(options);
    try { print(store.events(options.limit ? Number(options.limit) : undefined)); }
    finally { store.close(); }
    return;
  }
  if (command === 'verify') {
    const store = openStore(options);
    try { print(store.verify()); }
    finally { store.close(); }
    return;
  }

  deny('UNKNOWN_COMMAND');
}

main().catch(e => {
  console.error(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : 'UNKNOWN_ERROR' }));
  process.exitCode = 2;
});
