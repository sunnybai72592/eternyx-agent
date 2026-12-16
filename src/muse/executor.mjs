import { runVerifiedTool, toolCatalog } from '../core.mjs';
import { assertConnectorRegistry } from './connectors.mjs';

// The executor is the second seam: how a validated step becomes an effect.
//
// It runs two kinds of step and refuses everything else:
//
//   tool         one of the five deterministic local tools that already back
//                the governed runtime.
//   integration  a capability an operator registered with a connector manifest
//                (connectors.mjs). The manifest decides the side-effect class
//                and the handler; the orchestrator decides whether a write is
//                allowed to run yet.
//
// There is no network here and no credential. A connector handler is operator
// code supplied at construction; this slice ships no handler that reaches out.
// The orchestrator never changes across all of this: it hands a validated step
// to whichever executor it was given and trusts only the receipt that comes
// back. A capability that is not registered is a denial, not a partial result.
//
// `execute` returns a receipt-bearing result. Local receipts can be re-verified
// independently with `verifyLocalReceipt` in core.mjs; connector receipts are
// re-verified structurally with `verifyConnectorReceipt` in connectors.mjs.

const deny = code => { throw Error(code); };

export function createLocalToolExecutor({ connectors = null } = {}) {
  const catalog = toolCatalog();
  const supported = new Set(catalog.map(tool => tool.name));
  const registry = connectors === null ? null : assertConnectorRegistry(connectors);
  const integrations = registry ? registry.catalog() : Object.freeze([]);
  return Object.freeze({
    name: registry ? 'local-tools+connectors' : 'local-tools',
    catalog: () => structuredClone(catalog),
    supports: name => typeof name === 'string' && supported.has(name),
    // Whether a capability is a registered connector, and what it may do. The
    // orchestrator uses this to tell a waiting run from a runnable action and
    // to require an adjacent approval before a write.
    integrationCatalog: () => structuredClone(integrations),
    describeIntegration: capability => registry ? registry.describe(capability) : null,
    async execute(scope, step) {
      if (step === null || typeof step !== 'object') deny('UNSUPPORTED_STEP');
      if (step.kind === 'tool') {
        if (!supported.has(step.tool)) deny('TOOL_DENIED');
        const receipt = runVerifiedTool(step.tool, step.input, step.id);
        return Object.freeze({ status: 'verified', receipt });
      }
      if (step.kind === 'integration') {
        if (!registry) deny('CONNECTOR_NOT_REGISTERED');
        return registry.execute(scope, step.capability, step.input, step.id);
      }
      deny('UNSUPPORTED_STEP');
    }
  });
}

// A read-only executor for a thread that should only produce an answer. It
// advertises no tools and no connectors, so a plan that names one is refused by
// validation at execution time rather than silently skipped.
export function createNullExecutor() {
  return Object.freeze({
    name: 'null',
    catalog: () => [],
    supports: () => false,
    integrationCatalog: () => [],
    describeIntegration: () => null,
    async execute() { deny('TOOL_DENIED'); }
  });
}
