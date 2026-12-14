import { runVerifiedObjective } from './verified-objective.mjs';
import { createOllamaTransport } from './ollama-transport.mjs';
import { createOpenAICompatibleTransport } from './openai-compatible-transport.mjs';
import { createAgentAuthorizer } from './agent-authorization.mjs';
import { createPolicyBoundAuthorizer, agentPolicyReviewHash } from './agent-policy.mjs';
import { createAgentLoop, runDigest } from './agent-loop.mjs';
import { openAgentMissionLedger } from './agent-mission-ledger.mjs';
import { createObjectiveVerifier, createToolEvidenceAdjudicator } from './objective-verifier.mjs';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// Local agent CLI.
//
// Two transports are supported and both are loopback-only:
//   ETERNYX_AGENT_TRANSPORT=ollama       (default) uses the Ollama native
//                                         /api/chat tool_calls shape.
//   ETERNYX_AGENT_TRANSPORT=openai       uses the OpenAI-compatible
//                                         /v1/chat/completions shape.
//
// The objective is read from argv or stdin. The run prints the full turn
// record: every proposal, every authorization decision, every receipt and
// every refusal.
const deny = code => { throw new Error(code); };

function readStdin(strict) {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      data += chunk;
      if (data.length > 65536) {
        if (strict) reject(new Error('INVALID_OBJECTIVE'));
        data = data.slice(0, 65536);
      }
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const objectiveArgs = args.filter(a => a !== '--json');
  const verify = objectiveArgs[0] === '--verify';
  if (verify) objectiveArgs.shift();
  const objective = objectiveArgs.length > 0 ? objectiveArgs.join(' ') : (await readStdin(verify)).trim();
  if (!objective) deny('INVALID_OBJECTIVE');

  const kind = process.env.ETERNYX_AGENT_TRANSPORT || 'ollama';
  const model = process.env.ETERNYX_MODEL;
  if (!model) deny('MODEL_REQUIRED');

  let transport;
  if (kind === 'ollama') {
    transport = createOllamaTransport({
      enabled: process.env.ETERNYX_LOCAL_MODEL === '1',
      model,
      port: Number(process.env.ETERNYX_MODEL_PORT || 11434),
      timeoutMs: Number(process.env.ETERNYX_MODEL_TIMEOUT_MS || 120000)
    });
  } else if (kind === 'openai') {
    transport = createOpenAICompatibleTransport({
      enabled: process.env.ETERNYX_LOCAL_MODEL === '1',
      model,
      host: process.env.ETERNYX_MODEL_HOST || '127.0.0.1',
      port: Number(process.env.ETERNYX_MODEL_PORT || 8080),
      path: process.env.ETERNYX_MODEL_PATH || '/v1/chat/completions',
      timeoutMs: Number(process.env.ETERNYX_MODEL_TIMEOUT_MS || 120000)
    });
  } else {
    deny('UNKNOWN_TRANSPORT');
  }

  // The default authorizer asks the operator for a fresh grant on every call.
  // A reviewed policy file replaces that per-call approval with one reviewed
  // budget: the objective, the tools, the call count and the duration window
  // are approved once, and every call inside them still consumes its own
  // one-use grant. The policy is inert unless the exact typed confirmation is
  // supplied, and it is bound to the objective the operator is running.
  const policyPath = process.env.ETERNYX_AGENT_POLICY_PATH;
  let authorizer;
  let policyStatus = null;
  if (policyPath) {
    if (!isAbsolute(policyPath) || policyPath.includes('\0')) deny('INVALID_AGENT_POLICY');
    let policy;
    try { policy = JSON.parse(readFileSync(policyPath, 'utf8')); } catch { deny('INVALID_AGENT_POLICY'); }
    if (!policy || typeof policy !== 'object' || policy.objective !== objective) deny('AGENT_POLICY_OBJECTIVE_MISMATCH');
    const reviewHash = agentPolicyReviewHash(policy);
    const confirmation = process.env.ETERNYX_AGENT_POLICY_CONFIRMATION;
    authorizer = createPolicyBoundAuthorizer({ policy, reviewHash, confirmation });
    policyStatus = authorizer.status();
  } else {
    authorizer = createAgentAuthorizer();
  }
  // When a ledger path is given, every authorized tool call becomes a fenced
  // work item in the shared durable scheduler. Without it the loop keeps its
  // in-process behaviour and the scheduler stays untouched.
  const ledgerPath = process.env.ETERNYX_AGENT_LEDGER_PATH;
  const ledger = ledgerPath
    ? openAgentMissionLedger({ path: ledgerPath, scope: { actor: 'local-operator', tenant: 'local' } })
    : null;
  const options = {
    transport,
    authorizer,
    maxSteps: Number(process.env.ETERNYX_AGENT_MAX_STEPS || 8),
    ledger
  };

  // Whole-objective verification is opt-in. Without a reviewed criteria file
  // the run never claims the objective was fulfilled: receipts prove
  // individual actions, not the objective. With one, the criteria are
  // adjudicated against the recorded receipts after the conversation ends.
  const criteriaPath = process.env.ETERNYX_AGENT_CRITERIA;
  let verifier = null;
  let criteria = null;
  if (criteriaPath) {
    if (!isAbsolute(criteriaPath) || criteriaPath.includes('\0')) deny('INVALID_AGENT_CRITERIA');
    let parsed;
    try { parsed = JSON.parse(readFileSync(criteriaPath, 'utf8')); } catch { deny('INVALID_AGENT_CRITERIA'); }
    if (!Array.isArray(parsed)) deny('INVALID_AGENT_CRITERIA');
    criteria = parsed;
    verifier = createObjectiveVerifier({
      mode: 'offline-rehearsal',
      scope: { actor: 'local-operator', tenant: 'local' },
      adjudicator: createToolEvidenceAdjudicator()
    });
    options.verifier = verifier;
    options.criteria = criteria;
  }

  try {
    const result = verify
      ? await runVerifiedObjective(objective, options)
      : await createAgentLoop(options).run(objective);
    const payload = {
      ...result,
      digest: runDigest(result),
      grants: authorizer.stats().grants,
      ...(policyStatus ? { policy: authorizer.status() } : {})
    };
    if (json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`status: ${result.status}${result.reason ? ` (${result.reason})` : ''}`);
      for (const turn of result.turns) {
        console.log(`\nstep ${turn.step} [${turn.kind}]`);
        if (turn.text) console.log(`  model: ${turn.text}`);
        for (const call of turn.calls) {
          console.log(`  call ${call.tool} -> ${call.outcome}${call.reason ? ` (${call.reason})` : ''}`);
        }
      }
      if (result.final) console.log(`\nfinal: ${result.final}`);
      console.log(`objective verified: ${result.objectiveVerified} (${result.evidence})`);
      if (result.verification) {
        console.log(`verification: ${result.verification.state} (${result.verification.reason})`);
      }
      console.log(`\nreceipts: ${result.receipts.length}  refusals: ${result.refusals.length}  grants: ${authorizer.stats().grants}`);
      if (policyStatus) {
        const status = authorizer.status();
        console.log(`policy: ${status.policyId} (${status.state}) ${status.calls}/${status.maxCalls} calls`);
      }
      console.log(`digest: ${payload.digest}`);
    }
    process.exitCode = result.status === 'completed' ? 0 : 1;
  } finally {
    ledger?.close();
  }
}

main().catch(e => {
  console.error(JSON.stringify({ status: 'failed', error: e instanceof Error ? e.message : 'UNKNOWN_ERROR' }));
  process.exitCode = 2;
});
