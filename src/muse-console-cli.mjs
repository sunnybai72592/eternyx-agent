#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openThreadStore } from './muse/thread-store.mjs';
import { createModelGateway } from './muse/model-gateway.mjs';
import { createLocalToolExecutor } from './muse/executor.mjs';
import { createLocalPlanner } from './muse/local-planner.mjs';
import { openMuseConsole } from './muse/console.mjs';
import { createMuse } from './muse/orchestrator.mjs';

// Operator entry point for the Muse console.
//
// It opens the same scope-bound thread store the library uses and serves the
// local console over it: the thread list, a plan card per thread, the progress
// of the run, the approval that is waiting, the outcome and the evidence.
//
// The surface is loopback-only, refuses a foreign Host or Origin, and needs a
// per-process token for every state change. It holds no signing key, no
// credential and no model configuration.

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    actor: { type: 'string', default: 'local-operator' },
    tenant: { type: 'string', default: 'local' },
    integration: { type: 'string' }
  },
  allowPositionals: false
});

const ownDir = values.db ? null : mkdtempSync(join(tmpdir(), 'eternyx-muse-console-'));
const dbPath = values.db ?? join(ownDir, 'muse.sqlite');

const store = openThreadStore(dbPath);
const gateway = createModelGateway({ adapter: createLocalPlanner({ integration: values.integration ?? null }) });
const muse = createMuse({ store, gateway, executor: createLocalToolExecutor() });
const scope = { actor: values.actor, tenant: values.tenant };

const console_ = await openMuseConsole({ store, muse, scope });
console.log(`console  ${console_.url}`);
console.log(`scope    ${scope.actor} / ${scope.tenant}`);
console.log(`store    ${dbPath}`);
console.log('');
console.log('The console binds to loopback only. Press Ctrl-C to stop.');

const stop = async () => {
  await console_.close();
  store.close();
  if (ownDir) rmSync(ownDir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
