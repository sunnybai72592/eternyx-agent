import { parentPort, workerData, threadId } from 'node:worker_threads';
import { executeMission } from './core.mjs';

if (!parentPort) throw Error('WORKER_ONLY');

// The worker runs one delegated sub-mission. It receives only the reviewed
// task list: no filesystem, no network, no credentials and no authority. The
// parent re-verifies every receipt before it is accepted.
try {
  const result = executeMission({ objective: workerData.objective, tasks: workerData.tasks });
  parentPort.postMessage({
    threadId,
    receipts: result.receipts.map(r => ({ ...r })),
    costUsd: result.costUsd
  });
} catch {
  parentPort.postMessage({ threadId, error: 'SUBMISSION_FAILED' });
}
