// The governed planner, driven by a real local model.
//
// Everything above this module has driven the planner with a fixture: a
// scripted response that was already the answer. That proved the plumbing —
// the routing, the cost, the record, the boundary — and it proved nothing
// about the model, because the model was never asked anything.
//
// This module asks a real model a real question and lets the answer be wrong.
// The model is a local one, on IPv4 loopback, pinned by the digest the
// operator's own server reports, and it is not trusted: it proposes a step,
// the registry validates the tool and its input, the tool runs behind the
// verifier, and the verifier owns the verdict. A model that proposes a
// tool that does not exist, an argument of the wrong shape or a step that
// does not meet the reviewed criteria is refused, and the refusal is the
// evidence.
//
// What this does not close: a local model on loopback is not a hosted
// provider. No cloud model, no public network and no provider failure mode
// is exercised here, and the report says so rather than implying otherwise.
import { createOllamaAdapter } from './ollama.mjs';
import { installedDigest } from './local-model-acceptance.mjs';
import { createJsonTransportAdapter } from './governed-planner.mjs';
import { createGovernedPlanner } from './governed-planner.mjs';
import { openInferenceGateway } from './inference-gateway.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { openAuditChain } from './audit-chain.mjs';
import { createObjectiveVerifier, createToolEvidenceAdjudicator } from './objective-verifier.mjs';
import { runVerifiedTool, verifyLocalReceipt } from './core.mjs';
import { canonicalMissionIdFor, reconcileMissionCost } from './mission-identity.mjs';
import { createPrincipalAuthority } from './principal.mjs';
import { scopeFromPrincipal } from './mission-identity.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

// This module does not screen anything itself.
//
// It drives the governed planner, and the planner screens every observation
// before a model sees it. The delegation is named so the boundary registry
// can check that the target is itself declared and screened.
export const MODEL_BOUNDARY = Object.freeze({
  id: 'real-model-planner.governed-planner',
  kind: 'delegated screening',
  screening: 'delegated',
  delegates: 'governed-planner.observation',
  note: 'Screening is delegated to the governed planner boundary.'
});


export const REAL_MODEL_PLANNER_SCHEMA = 'eternyx-real-model-planner-v1';

const deny = code => { throw Error(code); };

// The mission the real model is asked to solve.
//
// It is deliberately small: one reviewed criterion, one registered tool, and
// numbers that have a right answer. A bigger mission would show off the
// model; it would not show that the model can drive the runtime.
export const REAL_MODEL_MISSION = Object.freeze({
  objective: 'Use the math.sum tool to add exactly these integers: 12, 25, 8, -5.',
  tool: 'math.sum',
  criteria: Object.freeze([Object.freeze({ id: 'total', statement: 'tool:math.sum.sum == 40' })])
});

// The transport is the real model, behind the gateway.
//
// The adapter is the same shape the gateway expects from any provider: it
// answers a payload with a neutral turn. The model is asked for JSON and the
// JSON is parsed once, by the adapter, so a malformed answer is a transport
// failure rather than a planner crash.
export function createLocalModelTransport({ model, port = 11434, timeoutMs = 120000 } = {}) {
  if (typeof model !== 'string' || model.length === 0) deny('INVALID_LOCAL_MODEL');
  const ollama = createOllamaAdapter({ enabled: true, model, port, timeoutMs });
  const adapter = createJsonTransportAdapter({ generate: request => ollama.generate(request) });
  return Object.freeze({
    model,
    adapter,
    // The digest is the server's own statement about which weights are
    // installed. It is checked before and after every call, so a model that
    // was swapped mid-run fails the run rather than passing it.
    async digest() { return installedDigest(port, model); }
  });
}

// Run the real model through the governed planner and verify what it did.
//
// The run needs an operator's confirmation, because it reaches a model
// server, and it needs the model to be named, because a model that is not
// pinned cannot be reviewed.
export async function runRealModelPlanner({
  dir,
  scope = { actor: 'release-operator', tenant: 'local' },
  key = randomBytes(48),
  clock = Date.now,
  model,
  port = 11434,
  timeoutMs = 120000,
  confirmed = false
} = {}) {
  if (confirmed !== true) deny('REAL_MODEL_NOT_CONFIRMED');
  if (typeof model !== 'string' || model.length === 0) deny('INVALID_LOCAL_MODEL');
  if (dir !== undefined && (typeof dir !== 'string' || dir.length === 0)) deny('INVALID_REAL_MODEL_DIR');

  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-real-model-'));
  const cleanup = !dir;
  const authority = createPrincipalAuthority({ key, clock });
  const issued = authority.issue({ sub: scope.actor, tenant: scope.tenant, role: 'operator', ttlMs: 600000 });
  const missionScope = scopeFromPrincipal(authority.verify(issued.token));

  const transport = createLocalModelTransport({ model, port, timeoutMs });
  const digest = await transport.digest();
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) deny('MODEL_NOT_INSTALLED');

  const missionId = canonicalMissionIdFor('real-model-mission');
  const ledger = openCostLedger(join(root, 'real-model-ledger.sqlite'), { clock });
  const gateway = openInferenceGateway(join(root, 'real-model-gateway.sqlite'), { mode: 'offline-review', scope: missionScope, clock, ledger });
  const audit = openAuditChain(join(root, 'real-model-audit.sqlite'), { key, clock });

  const report = {
    schema: REAL_MODEL_PLANNER_SCHEMA,
    model,
    modelDigest: digest,
    provider: 'ollama',
    transport: 'ipv4-loopback',
    hostedModelUsed: false,
    externalActions: false,
    missionId,
    passed: false,
    stages: []
  };

  try {
    // The mission's books are opened before the model is asked anything.
    ledger.openMission(missionScope, missionId, 100000);
    ledger.reserve(missionScope, missionId, 100000);

    gateway.registerTransport({
      id: 'local-model',
      provider: 'ollama',
      model,
      digest,
      locality: 'local',
      // A local model costs compute, not provider money. The transport
      // declares zero because there is no provider invoice to reconcile
      // against, and the report says which model produced the answer.
      costMicroUsd: 0,
      adapter: transport.adapter
    });
    gateway.route('planning', 'local-model');

    const planner = createGovernedPlanner({
      gateway,
      purpose: 'planning',
      sensitivity: 'internal',
      maxTokens: 512,
      maxCalls: 4,
      allowedTools: [REAL_MODEL_MISSION.tool],
      missionId,
      clock,
      validateTool: (name, args) => {
        try {
          const receipt = runVerifiedTool(name, args, 'validate');
          return receipt.status === 'verified';
        } catch {
          return false;
        }
      }
    });

    const plan = await planner.plan({
      state: { run: { objective: REAL_MODEL_MISSION.objective, criteria: REAL_MODEL_MISSION.criteria }, receipts: [] },
      stepCount: 0
    });
    report.stages.push({ id: 'planner-proposed-a-step', state: plan.kind === 'act' ? 'passed' : 'failed', detail: { kind: plan.kind, tool: plan.plan?.tool?.name ?? null, arguments: plan.plan?.tool?.arguments ?? null } });
    if (plan.kind !== 'act' || !plan.plan.tool) deny('REAL_MODEL_PLANNER_DID_NOT_ACT');
    if (plan.plan.tool.name !== REAL_MODEL_MISSION.tool) deny('REAL_MODEL_PLANNER_WRONG_TOOL');

    // The digest is re-read after the call: a model that was swapped while
    // the run was in flight fails the run.
    if (await transport.digest() !== digest) deny('MODEL_DIGEST_CHANGED');
    report.modelDigestChecked = true;

    // The proposal runs behind the registry and the verifier. The model
    // proposes; the verifier decides.
    const receipt = runVerifiedTool(plan.plan.tool.name, plan.plan.tool.arguments, 'real-model-task');
    report.stages.push({ id: 'the-proposal-ran-behind-the-registry', state: receipt.status === 'verified' && verifyLocalReceipt({ id: 'real-model-task', tool: plan.plan.tool.name, input: plan.plan.tool.arguments }, receipt) ? 'passed' : 'failed', detail: { output: receipt.output } });
    if (receipt.status !== 'verified') deny('REAL_MODEL_RECEIPT_NOT_VERIFIED');
    if (!verifyLocalReceipt({ id: 'real-model-task', tool: plan.plan.tool.name, input: plan.plan.tool.arguments }, receipt)) deny('REAL_MODEL_RECEIPT_NOT_VERIFIED');

    const verifier = createObjectiveVerifier({ mode: 'offline-rehearsal', scope: missionScope, adjudicator: createToolEvidenceAdjudicator(), maxAdjudications: 4, clock });
    const verdict = await verifier.verify({
      objective: REAL_MODEL_MISSION.objective,
      criteria: REAL_MODEL_MISSION.criteria.map(criterion => ({ ...criterion })),
      receipts: [{ ...receipt, taskId: 'real-model-task' }],
      final: null
    });
    report.stages.push({ id: 'the-verifier-owns-the-verdict', state: verdict.state === 'verified' ? 'passed' : 'failed', detail: { state: verdict.state, verificationHash: verdict.verificationHash ?? null } });
    if (verdict.state !== 'verified') deny('REAL_MODEL_OBJECTIVE_NOT_VERIFIED');

    // The mission's two books are joined.
    const reconciliation = reconcileMissionCost({ ledger, gateway, scope: missionScope, missionId });
    report.stages.push({ id: 'the-missions-books-are-joined', state: reconciliation.reconciled ? 'passed' : 'failed', detail: { ledgerSettledMicro: reconciliation.ledgerSettledMicro, gatewaySpentMicro: reconciliation.gatewaySpentMicro } });
    if (!reconciliation.reconciled) deny('REAL_MODEL_COST_NOT_RECONCILED');

    // The audit chain carries the mission id and recomputes.
    audit.append(missionScope, 'mission.planned', { missionId, model, digest }, { missionId });
    audit.append(missionScope, 'mission.finished', { missionId, externalActions: false }, { missionId });
    const chain = audit.verify();
    report.stages.push({ id: 'the-audit-chain-recomputes', state: chain.valid ? 'passed' : 'failed', detail: { entries: chain.entries } });
    if (!chain.valid) deny('REAL_MODEL_AUDIT_INVALID');
    if (audit.missionEntries(missionId).length !== 2) deny('REAL_MODEL_AUDIT_MISSION_MISSING');

    report.passed = report.stages.every(stage => stage.state === 'passed');
    report.output = receipt.output;
    report.verification = verdict.state;
  } catch (error) {
    report.stages.push({ id: 'the-run', state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } });
    report.passed = false;
    report.reason = error instanceof Error ? error.message : String(error);
  } finally {
    try { audit.close(); } catch { /* already closed */ }
    try { gateway.close(); } catch { /* already closed */ }
    try { ledger.close(); } catch { /* already closed */ }
    try { authority.close(); } catch { /* already closed */ }
    if (cleanup) rmSync(root, { recursive: true, force: true });
  }
  return report;
}
