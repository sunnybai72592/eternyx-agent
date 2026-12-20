import { createMusePlanner } from './model-planner.mjs';
import { validatePlan, planDigest } from './plan.mjs';

// A plan that came from a hosted provider.
//
// The closed plan schema is the same schema for every planner in this
// repository. A local model and a hosted model are both untrusted authors of
// the same artifact, so the hosted path does not get a wider shape, a wider
// tool set or a weaker check: the answer is normalised by the same planner,
// validated by the same `validatePlan`, and recorded with the same digest.
//
// The one thing the hosted path adds is provenance. A plan that reached this
// module came from a provider on another network, so the record names the
// provider, the model it claims to be, and the locality (`remote`). Nothing
// here trusts those names: they are what the adapter reported, not what was
// verified about it.
//
// A hosted planner refuses a local adapter. The whole point of this module is
// that the plan was authored off this machine; a loopback model reaching it
// would make the provenance a lie, and the lie would be in the record an
// operator later reads.
//
// What this does not close: a plan that passed the closed schema is a *shape*,
// not a correctness proof. It says the model proposed steps this agent can
// express, not that the steps are right, and it says nothing about what the
// provider did with the request on its way there.
export const HOSTED_MODEL_PLANNER_SCHEMA = 'eternyx-hosted-model-planner-v1';

const deny = code => { throw Error(code); };
const LABEL = /^[A-Za-z0-9_-]{1,64}$/;

export function createHostedModelPlanner({
  adapter,
  provider = 'hosted-candidate',
  model = null,
  name = 'hosted-model-planner'
} = {}) {
  if (adapter === null || typeof adapter !== 'object' || typeof adapter.generate !== 'function') {
    deny('INVALID_HOSTED_MODEL_ADAPTER');
  }
  // The adapter must say it is remote. A local adapter reaching this module
  // would put `remote` into a record that an operator reads as evidence.
  if (adapter.locality !== 'remote') deny('HOSTED_MODEL_ADAPTER_NOT_REMOTE');
  if (typeof provider !== 'string' || !LABEL.test(provider)) deny('INVALID_HOSTED_MODEL_PROVIDER');
  if (model !== null && (typeof model !== 'string' || model.length < 1 || model.length > 128)) {
    deny('INVALID_HOSTED_MODEL_NAME');
  }
  if (typeof name !== 'string' || !LABEL.test(name)) deny('INVALID_HOSTED_MODEL_PLANNER');

  const planner = createMusePlanner({ adapter, name });

  return Object.freeze({
    name,
    provider,
    model,
    locality: 'remote',
    async propose(request) {
      const plan = await planner.propose(request);
      // The same closed schema, checked again at this seam. The planner
      // validates its own output, and so does the gateway, and so does this
      // module: a plan that reached a record has passed the schema three
      // times, and the record says so.
      const validated = validatePlan(plan);
      return Object.freeze({
        schema: HOSTED_MODEL_PLANNER_SCHEMA,
        plan: validated,
        digest: planDigest(validated),
        provider,
        model,
        locality: 'remote'
      });
    }
  });
}
