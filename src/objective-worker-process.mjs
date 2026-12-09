// Separate OS worker process for one durable objective.
//
// The process executes the reviewed graph inside worker threads and reports
// every verified task receipt back to the supervising process. It never
// touches the durable store itself: the supervisor owns the database and
// persists checkpoints, so a crash here can only lose work that was never
// reported as verified.
import { createGraphSession } from './graph.mjs';

const send = (message) => new Promise((resolve) => {
  if (!process.send) { resolve(); return; }
  process.send(message, () => resolve());
});

const pending = new Map();
let session = null;
let releaseHold = null;

// A held worker never settles on its own. It only ends when the supervisor
// asks it to stop, so a test can observe a durable running claim.
function hold() {
 return new Promise((resolve) => { releaseHold = resolve; });
}

async function start(message) {
 if (message.fault === 'hold') {
  await hold();
  await send({ type: 'result', state: 'cancelled', tasks: [], peakWorkers: 0 });
  return;
 }
 session = createGraphSession(message.graph, {
    context: message.context,
    maxParallel: 1,
    timeoutMs: message.timeoutMs ?? 5000,
    checkpoints: message.checkpoints ?? null,
    onTaskVerified: async (taskId, receipt, threadId) => {
      // The acknowledgement is registered before the checkpoint is sent, so a
      // fast supervisor reply can never be lost.
      const acknowledged = new Promise((resolve) => pending.set(taskId, resolve));
      await send({ type: 'checkpoint', taskId, receipt, threadId });
      // The worker waits for the supervisor to confirm the checkpoint is
      // durable before the task counts as finished, so a crash can never
      // leave a task running on an unrecorded receipt.
      await acknowledged;
      if (message.fault === 'crash-after-checkpoint') process.exit(9);
      // A worker that hangs after its first checkpoint leaves the supervisor
      // holding a live claim with durable progress behind it, so a drill can
      // kill the supervisor mid-mission and prove the work resumes exactly
      // once.
      if (message.fault === 'hang-after-checkpoint') await hold();
    }
  });
  session.approve(message.graphHash, message.ttlMs ?? 60000);
  const snapshot = await session.execute();
  await send({
    type: 'result',
    state: snapshot.state,
    tasks: snapshot.tasks,
    peakWorkers: snapshot.peakWorkers
  });
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'start') {
    start(message).catch(async (error) => {
      await send({ type: 'error', code: typeof error?.message === 'string' ? error.message : 'WORKER_FAILED' });
      process.exit(1);
    });
    return;
  }
  if (message.type === 'ack') {
    const resolve = pending.get(message.taskId);
    if (resolve) { pending.delete(message.taskId); resolve(); }
    return;
  }
  if (message.type === 'cancel') {
   // Cancellation is observed here: the worker stops, cleanup runs and the
   // terminal state is only reported afterwards.
   if (releaseHold) { releaseHold(); return; }
   try { session?.cancel(); } catch { /* the terminal state is reported below */ }
  }
});

// The supervisor owns this worker. If the supervisor disappears, the worker
// must not keep running against a claim it can no longer observe.
process.on('disconnect', () => { process.exit(1); });
