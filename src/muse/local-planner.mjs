// A deterministic local planner.
//
// The platform needs *some* planner to exercise the loop without a model, and
// the loop must be demonstrable end to end offline. This adapter is that
// planner: it reads the objective and proposes one small plan. It is not a
// model, it does not pretend to be one, and it never widens what the executor
// allows — the plan it returns is validated like any other model's plan.
//
//   quoted text in the objective  ->  measure it with the local text tool
//   an integration is configured  ->  ask for that capability (which waits
//                                      until an operator registers it)
//   otherwise                     ->  answer from the evidence gathered

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);

export function createLocalPlanner({ name = 'local-planner', integration = null } = {}) {
  if (!label(name)) deny('INVALID_LOCAL_PLANNER');
  if (integration !== null && (typeof integration !== 'string' || !/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+){1,4}$/.test(integration))) {
    deny('INVALID_LOCAL_PLANNER');
  }
  return Object.freeze({
    name,
    async propose(request) {
      const objective = request && typeof request.objective === 'string' && request.objective.trim().length > 0
        ? request.objective
        : 'no objective';
      const steps = [];
      const quoted = /"([^"]{1,20000})"/.exec(objective);
      if (quoted) {
        steps.push({ id: 'step-1', kind: 'tool', title: 'Measure the quoted text', tool: 'text.stats', input: { text: quoted[1] } });
      }
      if (integration) {
        steps.push({ id: `step-${steps.length + 1}`, kind: 'integration', title: 'Reach an external app', capability: integration, input: { objective } });
      } else {
        steps.push({ id: `step-${steps.length + 1}`, kind: 'respond', title: 'Report the outcome', text: 'Completed the goal with the evidence recorded in this thread.' });
      }
      return { objective, steps };
    }
  });
}
