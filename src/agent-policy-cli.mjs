import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { agentPolicyReviewHash, createPolicyBoundAuthorizer, normalizeAgentPolicy } from './agent-policy.mjs';

// Operator tooling for reviewed agent policies.
//
// The agent CLI accepts a policy through ETERNYX_AGENT_POLICY_PATH. This CLI
// does not run the agent: it lets an operator read the exact normalized
// policy, print the derived review hash and the typed confirmation that
// approves it, and verify a confirmation before handing the file to a run.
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

async function main() {
  const { command, options } = parse(process.argv.slice(2));
  if (command === 'review') {
    const policy = readPolicy(options.policy);
    const normalized = normalizeAgentPolicy(policy);
    const reviewHash = agentPolicyReviewHash(policy);
    console.log(JSON.stringify({ policy: normalized, reviewHash, confirmation: 'APPROVE ' + reviewHash }, null, 2));
    return;
  }
  if (command === 'check') {
    const policy = readPolicy(options.policy);
    const reviewHash = agentPolicyReviewHash(policy);
    const authorizer = createPolicyBoundAuthorizer({ policy, reviewHash, confirmation: options.confirmation });
    console.log(JSON.stringify({ ok: true, reviewHash, policy: authorizer.status() }, null, 2));
    return;
  }
  deny('UNKNOWN_COMMAND');
}

main().catch(e => {
  console.error(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : 'UNKNOWN_ERROR' }));
  process.exitCode = 2;
});
