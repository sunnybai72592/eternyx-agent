import { runVerifiedTool, toolCatalog } from '../core.mjs';

// The executor is the second seam: how a validated step becomes an effect.
//
// The default executor runs only the five deterministic local tools that
// already back the governed runtime. It does not read files, open a socket or
// reach a model. A later slice registers connectors here, but the orchestrator
// never changes: it hands a validated step to whichever executor it was given
// and trusts only the receipt that comes back.
//
// `execute` returns a receipt-bearing result; a tool that is not registered is
// a denial, not a partial result. The orchestrator records the receipt and can
// later re-verify it independently with `verifyLocalReceipt` in `core.mjs`.

const deny = code => { throw Error(code); };

export function createLocalToolExecutor() {
  const catalog = toolCatalog();
  const supported = new Set(catalog.map(tool => tool.name));
  return Object.freeze({
    name: 'local-tools',
    catalog: () => structuredClone(catalog),
    supports: name => typeof name === 'string' && supported.has(name),
    async execute(_scope, step) {
      if (step === null || typeof step !== 'object' || step.kind !== 'tool') deny('UNSUPPORTED_STEP');
      if (!supported.has(step.tool)) deny('TOOL_DENIED');
      const receipt = runVerifiedTool(step.tool, step.input, step.id);
      return Object.freeze({ status: 'verified', receipt });
    }
  });
}

// A read-only executor for a thread that should only produce an answer. It
// advertises no tools, so a plan that names one is refused by validation at
// execution time rather than silently skipped.
export function createNullExecutor() {
  return Object.freeze({
    name: 'null',
    catalog: () => [],
    supports: () => false,
    async execute() { deny('TOOL_DENIED'); }
  });
}
