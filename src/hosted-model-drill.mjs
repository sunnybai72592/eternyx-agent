// The hosted model drill: a goal is planned by a provider on another network,
// and the plan is checked by the same closed schema before anything runs.
//
// P4 asks for a real model: planning that runs against a chosen provider
// rather than against a laptop's model server. This drill proves the part
// that can be proved honestly:
//
//   * **offline controls** — three answers from a stub provider are put
//     through the hosted planner. An answer the schema rejects never becomes
//     a plan. An answer that names a tool this agent does not have loses
//     that step rather than gaining a capability. An answer the schema
//     accepts arrives with the digest of the exact plan that was validated.
//   * **the live call** — when the operator asks for it, the same planner is
//     given to a real provider over the network. The plan it returns is
//     validated by the same `validatePlan`, and the record names the
//     provider, the model it claims to be and the fact that the call left
//     this machine.
//
// The credential truth is reported, not assumed. A call that carried an
// operator-held key says so; a call that ran on the provider's anonymous
// tier says that instead, and the two are not the same claim. The drill
// never writes a key anywhere.
//
// What this does not close: a plan that passed the closed schema is a shape,
// not a correctness proof. The drill does not show that the plan is the plan
// a person wanted, that the steps are right, or that the provider honoured
// its terms. It does not close the provider's retention, quota, identity or
// data handling, and a call on an anonymous tier does not close the
// requirement that the provider be one the operator holds a credential for.
import { createHostedProviderAdapter, createHostedProviderScreener } from './hosted-provider.mjs';
import { createHostedModelPlanner, HOSTED_MODEL_PLANNER_SCHEMA } from './muse/hosted-model-planner.mjs';
import { validatePlan } from './muse/plan.mjs';

export const HOSTED_MODEL_DRILL_SCHEMA = 'eternyx-hosted-model-drill-v1';

const deny = code => { throw Error(code); };

const DEFAULT_OBJECTIVE = 'Add 12 and 25';

function stubAdapter(reply) {
  return { locality: 'remote', generate: async () => reply };
}

async function attempt(fn) {
  try {
    const value = await fn();
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'UNKNOWN_FAILURE' };
  }
}

// The three offline controls. They run against a stub provider, so they are
// about the seam and not about any provider's behaviour.
async function offlineControls() {
  const rejected = await attempt(async () => {
    const planner = createHostedModelPlanner({ adapter: stubAdapter('this is not a plan') });
    return planner.propose({ objective: DEFAULT_OBJECTIVE });
  });
  const dropped = await attempt(async () => {
    const planner = createHostedModelPlanner({
      adapter: stubAdapter(JSON.stringify({
        objective: DEFAULT_OBJECTIVE,
        steps: [
          { id: 'a', kind: 'tool', title: 'Send', tool: 'mail.send', input: { to: 'a@b.c' } },
          { id: 'b', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } },
          { id: 'c', kind: 'respond', title: 'Answer', text: 'The total is 37.' }
        ]
      }))
    });
    return planner.propose({ objective: DEFAULT_OBJECTIVE });
  });
  const accepted = await attempt(async () => {
    const planner = createHostedModelPlanner({
      adapter: stubAdapter(JSON.stringify({
        objective: DEFAULT_OBJECTIVE,
        steps: [
          { id: 'a', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } },
          { id: 'b', kind: 'respond', title: 'Answer', text: 'The total is 37.' }
        ]
      }))
    });
    return planner.propose({ objective: DEFAULT_OBJECTIVE });
  });

  return {
    rejectedAnswerBecomesNoPlan: rejected.ok === false && rejected.error === 'INVALID_MODEL_JSON',
    rejectedAnswerError: rejected.ok ? null : rejected.error,
    unknownToolStepDropped: dropped.ok === true &&
      dropped.value.plan.steps.every(step => step.tool !== 'mail.send'),
    acceptedPlanIsValidated: accepted.ok === true &&
      accepted.value.plan.steps.length > 0 &&
      JSON.stringify(validatePlan(accepted.value.plan)) === JSON.stringify(accepted.value.plan),
    acceptedPlanHasDigest: accepted.ok === true && typeof accepted.value.digest === 'string' &&
      /^[0-9a-f]{64}$/.test(accepted.value.digest)
  };
}

// The live call. The adapter is built here so the drill owns the only place
// a request can leave this machine.
async function liveCall({
  baseUrl,
  model,
  apiKey,
  allowedHosts,
  timeoutMs,
  objective,
  fetcher = globalThis.fetch
}) {
  const adapter = createHostedProviderAdapter({
    enabled: true,
    baseUrl,
    model,
    apiKey,
    allowedHosts,
    timeoutMs,
    fetcher,
    screener: createHostedProviderScreener(),
    requireFresh: true,
    nonce: true
  });
  const planner = createHostedModelPlanner({
    adapter,
    provider: adapter.provider,
    model: adapter.model
  });
  const outcome = await attempt(() => planner.propose({ objective }));
  const status = adapter.status();
  return {
    dispatched: true,
    ok: outcome.ok,
    error: outcome.ok ? null : outcome.error,
    httpStatus: status.lastHttpStatus,
    servedModel: status.lastModel,
    providerError: status.lastErrorDetail ?? null,
    cached: status.lastCache?.hit === true,
    cacheEvidence: status.lastCache ? { ...status.lastCache } : null,
    bytesSent: status.bytesSent,
    bytesReceived: status.bytesReceived,
    plan: outcome.ok ? outcome.value.plan : null,
    digest: outcome.ok ? outcome.value.digest : null,
    locality: 'remote'
  };
}

// The drill. `live` is false unless the operator asked for it, and the
// credential truth is reported either way.
export async function runHostedModelDrill({
  live = false,
  adapter = null,
  baseUrl = null,
  model = null,
  apiKey = null,
  allowedHosts = null,
  timeoutMs = 60000,
  objective = DEFAULT_OBJECTIVE,
  fetcher = globalThis.fetch
} = {}) {
  if (typeof objective !== 'string' || objective.trim().length === 0 || objective.length > 2000) {
    deny('INVALID_HOSTED_MODEL_OBJECTIVE');
  }
  const controls = await offlineControls();
  const controlsPassed = Object.values(controls).every(value => value === true || typeof value === 'string');

  let call = null;
  if (live) {
    if (adapter !== null) {
      const planner = createHostedModelPlanner({ adapter, provider: adapter.provider, model: adapter.model });
      const outcome = await attempt(() => planner.propose({ objective }));
      const status = typeof adapter.status === 'function' ? adapter.status() : null;
      // A caller-supplied adapter is not trusted to have refused a cached
      // answer. If its own record says the answer came from a cache, the
      // drill says so rather than reporting a fresh hosted inference.
      const cached = status?.lastCache?.hit === true;
      call = {
        dispatched: true,
        ok: outcome.ok && !cached,
        error: cached ? 'HOSTED_PROVIDER_CACHED_RESPONSE' : (outcome.ok ? null : outcome.error),
        httpStatus: status ? status.lastHttpStatus : null,
        servedModel: status ? status.lastModel : null,
        providerError: status?.lastErrorDetail ?? null,
        cached,
        cacheEvidence: status?.lastCache ? { ...status.lastCache } : null,
        plan: outcome.ok ? outcome.value.plan : null,
        digest: outcome.ok ? outcome.value.digest : null,
        locality: 'remote'
      };
    } else {
      if (baseUrl === null || model === null || allowedHosts === null) {
        deny('INVALID_HOSTED_MODEL_CONFIG');
      }
      call = await liveCall({ baseUrl, model, apiKey, allowedHosts, timeoutMs, objective, fetcher });
    }
  }

  // The credential truth. A key in the environment is an operator-held
  // credential; no key is the provider's anonymous tier, which is a
  // different claim and is named as such.
  const credential = apiKey === null || apiKey === undefined
    ? { held: false, source: 'provider-anonymous-tier' }
    : { held: true, source: 'operator-held-key' };

  const passed = controlsPassed &&
    (call === null || (call.ok === true && call.plan !== null && call.digest !== null));

  return {
    schema: HOSTED_MODEL_DRILL_SCHEMA,
    plannerSchema: HOSTED_MODEL_PLANNER_SCHEMA,
    status: passed ? 'passed' : 'failed',
    live: live === true,
    objective,
    controls,
    call,
    credential,
    limits: [
      'One call. No retry, no fallback, no provider switch.',
      'A cached answer is refused: only a fresh generation counts as hosted inference.',
      'A plan that passed the closed schema is a shape, not a correctness proof.',
      'The client cannot attest what the provider retains, logs or trains on.'
    ],
    whatThisDoesNotClose:
      'What this does not close: a plan the closed schema accepted is a shape, not evidence that the plan is ' +
      'right or wanted. The drill does not close the provider\'s retention, terms, data handling, identity or ' +
      'quota, and a call that ran on the provider\'s anonymous tier does not close the requirement that the ' +
      'provider be one the operator holds a credential for.'
  };
}
