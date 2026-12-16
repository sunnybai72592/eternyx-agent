#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { openThreadStore } from './muse/thread-store.mjs';
import { createModelGateway, scriptedGateway } from './muse/model-gateway.mjs';
import { createLocalToolExecutor } from './muse/executor.mjs';
import { createMuse } from './muse/orchestrator.mjs';

// Operator entry point for the Muse-class platform core.
//
// This runs one goal end to end against the deterministic local executor and a
// scripted plan. It is deliberately not a demo of a model: it is the same loop
// a real gateway will drive later, with the plan pinned so the run is
// reproducible and the thread can be inspected step by step.

const { values } = parseArgs({
  options: {
    goal: { type: 'string', default: 'Measure the text "the quick brown fox jumps over the lazy dog"' },
    title: { type: 'string', default: 'Measure a sentence' },
    thread: { type: 'string', default: 'demo-thread' },
    integration: { type: 'string' },
    db: { type: 'string' },
    json: { type: 'boolean', default: false }
  },
  allowPositionals: false
});

const objective = values.goal;
if (typeof objective !== 'string' || objective.trim().length === 0) {
  console.error('INVALID_GOAL: --goal must be a non-empty string');
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]{1,64}$/.test(values.thread)) {
  console.error('INVALID_THREAD_ID');
  process.exit(1);
}

const ownDir = values.db ? null : mkdtempSync(join(tmpdir(), 'eternyx-muse-'));
const dbPath = values.db ?? join(ownDir, 'muse.sqlite');

function buildPlan({ objective }) {
  const steps = [];
  const quoted = /"([^"]{1,20000})"/.exec(objective);
  if (quoted) {
    steps.push({ id: 'step-1', kind: 'tool', title: 'Measure the quoted text', tool: 'text.stats', input: { text: quoted[1] } });
  }
  if (values.integration) {
    steps.push({ id: `step-${steps.length + 1}`, kind: 'integration', title: 'Reach an external app', capability: values.integration, input: { objective } });
  } else {
    steps.push({ id: `step-${steps.length + 1}`, kind: 'respond', title: 'Report the outcome', text: 'Completed the goal with the evidence recorded in this thread.' });
  }
  return { objective, steps };
}

const store = openThreadStore(dbPath);
const gateway = createModelGateway({ adapter: scriptedGateway([buildPlan({ objective })]) });
const muse = createMuse({ store, gateway, executor: createLocalToolExecutor() });
const scope = { actor: 'local-operator', tenant: 'local' };

let result;
try {
  result = await muse.startAndRun(scope, { threadId: values.thread, title: values.title, objective });
  const turns = store.turns(scope, values.thread);
  const verified = store.verify(scope, values.thread);
  if (values.json) {
    console.log(JSON.stringify({ result, thread: store.thread(scope, values.thread), turns, verified, dbPath }, null, 2));
  } else {
    console.log(`thread   ${values.thread}`);
    console.log(`status   ${result.status}`);
    console.log(`verified ${verified.ok} (${verified.turns} turns)`);
    if (result.text) console.log(`outcome  ${result.text}`);
    if (result.capability) console.log(`needs    ${result.capability}`);
    console.log('');
    for (const turn of turns) {
      console.log(`#${turn.seq} ${turn.role}/${turn.kind}`);
      console.log(JSON.stringify(turn.body));
    }
    console.log('');
    console.log(`store    ${dbPath}`);
  }
  if (result.status === 'failed') process.exitCode = 1;
} catch (e) {
  console.error(String(e?.message ?? e));
  process.exitCode = 1;
} finally {
  store.close();
  if (ownDir) rmSync(ownDir, { recursive: true, force: true });
}
