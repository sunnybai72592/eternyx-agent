// Supervised objective runtime.
//
// The supervisor owns the durable claim, spawns a separate OS worker process
// for the reviewed graph and relays each verified task receipt into the
// durable store before the worker is allowed to continue. Nothing here is
// automatic: an interrupted objective is only continued after an explicit
// reviewed resume, and the slot is released by a durable settlement, never by
// an in-memory guess.
import { fork } from 'node:child_process';
import { verifyLocalReceipt } from './core.mjs';

const deny = (code) => { throw Error(code); };
const WORKER = new URL('./objective-worker-process.mjs', import.meta.url);

function spawnWorker(){
 return fork(WORKER, [], {
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  execArgv: [],
  env: { PATH: process.env.PATH ?? '', ETERNYX_WORKER: '1' }
 });
}

// Supervise exactly one approved objective of this owner.
// Returns the settled record, or null when no approved objective exists.
//
// The supervisor renews the durable lease while the worker runs. A worker that
// is alive but slow is not the same as a worker that died, and the durable
// state must be able to tell the difference.
export async function superviseNext(store, owner, { clock = Date.now, timeoutMs = 5000, fault = null, pollMs = 20, heartbeatMs = 20000 } = {}) {
 const scope = store.scope(owner);
 const claim = scope.claimNext();
 if (!claim) return null;
 const worker = spawnWorker();
 let settled = false;
 const finish = (value) => { settled = true; return value; };
 try {
  const outcome = await new Promise((resolve, reject) => {
   const checkpoints = claim.checkpoints ?? {};
   worker.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'checkpoint') {
     const task = claim.graph.tasks.find(t => t.id === message.taskId);
     // The worker is untrusted for durability: the receipt is verified here
     // before it is written, and the worker only continues once the
     // checkpoint is durable.
     if (!task || !verifyLocalReceipt(task, message.receipt)) { reject(Error('INVALID_CHECKPOINT')); return; }
     try { scope.recordCheckpoint({ id: claim.id, token: claim.token, taskId: message.taskId, receipt: message.receipt, threadId: message.threadId }); }
     catch (error) { reject(error); return; }
     worker.send({ type: 'ack', taskId: message.taskId });
     return;
    }
    if (message.type === 'result') { resolve({ kind: 'result', result: message }); return; }
    if (message.type === 'error') { resolve({ kind: 'error', code: message.code }); return; }
   });
   worker.on('error', () => resolve({ kind: 'crash', code: 'WORKER_FAILED' }));
   worker.on('exit', (code) => {
    if (!settled) resolve({ kind: 'crash', code: code === 0 ? 'WORKER_EXITED' : 'WORKER_CRASHED' });
   });
   worker.send({
    type: 'start',
    graph: claim.graph,
    checkpoints,
    context: { actor: owner.actor, tenant: owner.tenant, resource: 'local-compute' },
    graphHash: claim.graphHash,
    ttlMs: 60000,
    timeoutMs,
    fault
   });
   // The lease is renewed for as long as this process still holds the claim.
   // If the claim was taken over, the renewal is refused and the worker is
   // stopped: this process is no longer the authority for this objective.
   const lease = setInterval(() => {
    try { scope.renewLease({ id: claim.id, token: claim.token }); }
    catch {
     clearInterval(lease);
     try { worker.send({ type: 'cancel' }); } catch { /* already gone */ }
     const kill = setTimeout(() => { try { worker.kill('SIGKILL'); } catch { /* already gone */ } }, 2000);
     worker.once('exit', () => clearTimeout(kill));
    }
   }, heartbeatMs);
   lease.unref();
   // A cancellation request is durable before the worker is asked to stop.
   // The worker is only terminated after the request is observed here.
   const timer = setInterval(() => {
    try {
     const record = scope.inspect(claim.id);
     if (record.error === 'CANCEL_REQUESTED' || record.state !== 'running') {
      clearInterval(timer);
      worker.send({ type: 'cancel' });
      const kill = setTimeout(() => { try { worker.kill('SIGKILL'); } catch { /* already gone */ } }, 2000);
      worker.once('exit', () => clearTimeout(kill));
     }
    } catch { clearInterval(timer); }
   }, pollMs);
   worker.once('exit', () => { clearInterval(timer); clearInterval(lease); });
  });
  if (outcome.kind === 'result') {
   const done = outcome.result;
   if (done.state === 'cancelled') {
    // The worker stopped and cleanup finished before this terminal state.
    return finish(scope.settle({ id: claim.id, token: claim.token, outcome: 'cancelled', result: null, error: null }));
   }
   const tasks = done.tasks ?? [];
   const ok = done.state === 'completed' && tasks.length === claim.graph.tasks.length &&
    tasks.every((record, index) => {
     const task = claim.graph.tasks[index];
     return record?.id === task.id && record.state === 'verified' && record.error === null &&
      Number.isSafeInteger(record.threadId) && record.threadId > 0 && verifyLocalReceipt(task, record.receipt);
    });
   if (!ok) return finish(scope.settle({ id: claim.id, token: claim.token, outcome: 'failed', result: null, error: 'OBJECTIVE_WORKER_FAILED' }));
   return finish(scope.settle({
    id: claim.id,
    token: claim.token,
    outcome: 'completed',
    error: null,
    result: {
     schema: 'eternyx-durable-objective-result-v1',
     runId: claim.id,
     reviewHash: claim.reviewHash,
     graphHash: claim.graphHash,
     tasks,
     peakWorkers: done.peakWorkers,
     externalActions: false
    }
   }));
  }
  if (outcome.kind === 'error') {
   return finish(scope.settle({ id: claim.id, token: claim.token, outcome: 'failed', result: null, error: 'OBJECTIVE_WORKER_FAILED' }));
  }
  // The worker died without a result. The outcome is ambiguous, so the claim
  // becomes interrupted: verified checkpoints survive, nothing is retried and
  // no cancellation is acknowledged.
  return finish(scope.settle({ id: claim.id, token: claim.token, outcome: 'interrupted', result: null, error: 'WORKER_CRASHED' }));
 } finally {
  try { worker.kill('SIGKILL'); } catch { /* already exited */ }
  worker.disconnect?.();
 }
}
