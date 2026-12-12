import { existsSync } from 'node:fs';
import { openObjectiveRuntime } from './objective-runtime.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { openExpectationContract } from './expectation-contract.mjs';
import { openAuditChain } from './audit-chain.mjs';
import { openMissionConsole } from './mission-console.mjs';
import { openStaleMandateSurface } from './stale-mandate.mjs';

// The mission console host.
//
// The console itself reads four stores. Somebody has to open them, and the
// person doing that should not have to know the order they must be opened in,
// nor what a half-open set of stores means. This module is that person.
//
// Two rules govern what this module will do:
//
//   1. It never creates a store. A console reads what a run already wrote.
//      If a store is not on disk, the console is simply absent, and the
//      workspace says so rather than opening an empty database and showing
//      an empty mission list as if it were the truth.
//
//   2. It never opens a store it cannot read. A store that refuses to open,
//      or a chain whose key does not match the one the entries were signed
//      with, produces no console at all rather than a console that shows a
//      partially readable history.
//
// What this does not close: the scope here is a caller-supplied label and not
// a person, the audit chain is tamper-evident and not tamper-proof, and every
// store read here is a local rehearsal file on one machine.
export const MISSION_CONSOLE_HOST_SCHEMA = 'eternyx-mission-console-host-v1';

export const CONSOLE_HOST_REASONS = Object.freeze([
  'MISSION_CONSOLE_NOT_CONFIGURED',
  'MISSION_CONSOLE_STORE_MISSING',
  'MISSION_CONSOLE_STORE_UNREADABLE'
]);

const deny = code => { throw Error(code); };

function usablePath(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') && existsSync(value);
}

// Open the console over the four stores it reads.
//
// The return value is always an object. `console` is null when there is
// nothing to read, and `reason` says why in a code rather than in prose.
export function openMissionConsoleHost({
  runtimePath = null,
  ledgerPath = null,
  contractPath = null,
  chainPath = null,
  reEngagementPath = null,
  key = null,
  scope = { actor: 'local-operator', tenant: 'local' },
  clock = Date.now
} = {}) {
  const paths = { runtimePath, ledgerPath, contractPath, chainPath };
  const configured = Object.values(paths).every(value => typeof value === 'string' && value.length > 0);
  if (!configured) return { schema: MISSION_CONSOLE_HOST_SCHEMA, console: null, reason: 'MISSION_CONSOLE_NOT_CONFIGURED', close: () => {} };
  if (!Object.values(paths).every(usablePath)) return { schema: MISSION_CONSOLE_HOST_SCHEMA, console: null, reason: 'MISSION_CONSOLE_STORE_MISSING', close: () => {} };
  if (!Buffer.isBuffer(key) || key.length < 32) return { schema: MISSION_CONSOLE_HOST_SCHEMA, console: null, reason: 'MISSION_CONSOLE_STORE_UNREADABLE', close: () => {} };
  // The re-engagement record is optional. When it is configured it must be
  // there, exactly like the other stores: the host never creates a store, and
  // it never opens a half-written one.
  if (reEngagementPath !== null && (typeof reEngagementPath !== 'string' || reEngagementPath.length === 0)) return { schema: MISSION_CONSOLE_HOST_SCHEMA, console: null, reason: 'MISSION_CONSOLE_NOT_CONFIGURED', close: () => {} };
  if (reEngagementPath !== null && !usablePath(reEngagementPath)) return { schema: MISSION_CONSOLE_HOST_SCHEMA, console: null, reason: 'MISSION_CONSOLE_STORE_MISSING', close: () => {} };

  const opened = [];
  try {
    const runtime = openObjectiveRuntime(runtimePath, { mode: 'offline-review', scope, clock });
    opened.push(runtime);
    const ledger = openCostLedger(ledgerPath, { clock });
    opened.push(ledger);
    const contracts = openExpectationContract(contractPath, { mode: 'local-rehearsal', scope, clock });
    opened.push(contracts);
    const chain = openAuditChain(chainPath, { key, clock });
    opened.push(chain);
    // The console reads the re-engagement records; it never watches for
    // them. The watcher is a separate thing with its own verified sources,
    // and a console that watched would be a console that could write.
    const reengagements = reEngagementPath === null
      ? null
      : openStaleMandateSurface(reEngagementPath, { mode: 'local-rehearsal', scope, clock });
    if (reengagements) opened.push(reengagements);
    const console = openMissionConsole({ runtime, ledger, contracts, chain, reengagements }, { mode: 'local-rehearsal', scope });
    return {
      schema: MISSION_CONSOLE_HOST_SCHEMA,
      console,
      reason: null,
      close: () => { while (opened.length) { try { opened.pop().close(); } catch { /* a closed store must not hide the others */ } } }
    };
  } catch (error) {
    while (opened.length) { try { opened.pop().close(); } catch { /* a closed store must not hide the others */ } }
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message : null;
    deny(code ?? 'MISSION_CONSOLE_STORE_UNREADABLE');
  }
}
