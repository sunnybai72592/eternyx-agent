import { runVerifiedObjective } from './verified-objective.mjs';
import { createOllamaTransport } from './ollama-transport.mjs';
import { createOpenAICompatibleTransport } from './openai-compatible-transport.mjs';
import { createAgentAuthorizer } from './agent-authorization.mjs';
import { createPolicyBoundAuthorizer, agentPolicyReviewHash } from './agent-policy.mjs';
import { openAgentPolicyStore } from './agent-policy-store.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { createAgentLoop, runDigest } from './agent-loop.mjs';
import { openAgentMissionLedger } from './agent-mission-ledger.mjs';
import { openAgentRunJournal } from './agent-run-journal.mjs';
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
  // A durable store is the stronger form: the reviewed budget is written to
  // SQLite, so restarting the process does not reset the call count or the
  // expiry window. Exactly one of the two policy sources may be given.
  const policyStorePath = process.env.ETERNYX_AGENT_POLICY_STORE;
  let authorizer;
  let policyStatus = null;
  let policyStore = null;
  if (policyPath && policyStorePath) deny('AMBIGUOUS_AGENT_POLICY');
  if (policyStorePath) {
    if (!isAbsolute(policyStorePath) || policyStorePath.includes('\0')) deny('INVALID_POLICY_STORE_PATH');
    // A priced policy may be bound to the authoritative cost ledger, so the
    // money ceiling is charged and settled there rather than only counted.
    const costLedgerPath = process.env.ETERNYX_AGENT_COST_LEDGER;
    let costLedger = null;
    if (costLedgerPath) {
      if (!isAbsolute(costLedgerPath) || costLedgerPath.includes('\0')) deny('INVALID_COST_LEDGER_PATH');
      costLedger = openCostLedger(costLedgerPath);
    }
    policyStore = openAgentPolicyStore(policyStorePath, {
      mode: 'local-rehearsal',
      scope: {
        actor: process.env.ETERNYX_POLICY_SCOPE_ACTOR || 'local-operator',
        tenant: process.env.ETERNYX_POLICY_SCOPE_TENANT || 'local'
      },
      costLedger
    });
    const active = policyStore.active();
    if (!active) deny('AGENT_POLICY_NO_ACTIVE_POLICY');
    if (active.objective !== objective) deny('AGENT_POLICY_OBJECTIVE_MISMATCH');
    authorizer = policyStore;
    policyStatus = policyStore.status();
  } else if (policyPath) {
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
  // A run journal makes the run resumable. It is opt-in through a path, and
  // it needs a stable run id so a restarted process finds the same checkpoint
  // instead of starting over. The id is the operator's to keep across restarts.
  const journalPath = process.env.ETERNYX_AGENT_RUN_JOURNAL;
  let journal = null;
  let journalRunId = null;
  if (journalPath) {
    if (!isAbsolute(journalPath) || journalPath.includes('\0')) deny('INVALID_RUN_JOURNAL_PATH');
    journalRunId = process.env.ETERNYX_AGENT_RUN_ID;
    if (!journalRunId) deny('AGENT_RUN_ID_REQUIRED');
    journal = openAgentRunJournal(journalPath, {
      mode: 'local-rehearsal',
      scope: { actor: 'local-operator', tenant: 'local' }
    });
  }
  const options = {
    transport,
    authorizer,
    maxSteps: Number(process.env.ETERNYX_AGENT_MAX_STEPS || 8),
    ledger,
    ...(journal ? { journal, runId: journalRunId } : {})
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

  // The two policy sources expose different surfaces: the in-process
  // authorizer counts grants in memory, the durable store keeps them per
  // policy. Normalize both for the report.
  const grantCount = () => policyStore
    ? policyStore.status().policies.reduce((sum, p) => sum + p.grants, 0)
    : authorizer.stats().grants;
  const policySnapshot = () => policyStore ? policyStore.status() : (policyStatus ? authorizer.status() : null);

  try {
    const result = verify
      ? await runVerifiedObjective(objective, options)
      : await createAgentLoop(options).run(objective);
    const payload = {
      ...result,
      digest: runDigest(result),
      grants: grantCount(),
      ...(policyStatus ? { policy: policySnapshot() } : {})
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
      console.log(`\nreceipts: ${result.receipts.length}  refusals: ${result.refusals.length}  grants: ${grantCount()}`);
      if (journal) console.log(`run: ${journalRunId} (${result.journal?.resumed ? 'resumed' : 'fresh'}, ${result.turns.length} steps)`);
      if (policyStatus) {
        const snapshot = policySnapshot();
        const shown = policyStore ? snapshot.active : snapshot;
        if (shown) {
          const cost = shown.maxCostMicro > 0 ? `, $${(shown.costMicro / 1000000).toFixed(4)}/$${(shown.maxCostMicro / 1000000).toFixed(4)}` : '';
          console.log(`policy: ${shown.policyId} (${shown.state}) ${shown.calls}/${shown.maxCalls} calls${cost}, ${shown.remaining} remaining`);
        }
      }
      console.log(`digest: ${payload.digest}`);
    }
    process.exitCode = result.status === 'completed' ? 0 : 1;
  } finally {
    ledger?.close();
    journal?.close();
    policyStore?.close();
  }
}

main().catch(e => {
  console.error(JSON.stringify({ status: 'failed', error: e instanceof Error ? e.message : 'UNKNOWN_ERROR' }));
  process.exitCode = 2;
});
