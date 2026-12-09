import {openObjectiveQueue} from './objective-queue.mjs';
import {openDurableScheduler} from './durable-scheduler.mjs';
import {openAuditChain} from './audit-chain.mjs';
import {objectiveAdapter,runScheduler} from './mission-scheduler.mjs';
import {randomBytes} from 'node:crypto';

// A supervised mission runner.
//
// The runner owns three stores and one rule: every durable step is recorded
// in the audit chain by this process, never by the model and never by the
// worker. A worker that dies leaves a gap that the chain makes visible.
const deny = (code) => { throw Error(code); };
const label = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);

export async function runMission ({
  queuePath,
  schedulerPath,
  auditPath,
  scope,
  key = randomBytes(48),
  clock = Date.now,
  maxRounds = 50
}) {
  if (typeof queuePath !== 'string' || typeof schedulerPath !== 'string' || typeof auditPath !== 'string') deny('INVALID_MISSION_RUNNER');
  if (!scope || typeof scope.actor !== 'string' || typeof scope.tenant !== 'string') deny('INVALID_MISSION_RUNNER');
  const queue = openObjectiveQueue(queuePath, { mode: 'local-rehearsal', clock });
  const scheduler = openDurableScheduler(schedulerPath, { mode: 'local-rehearsal', clock });
  const audit = openAuditChain(auditPath, { key, clock });
  const q = queue.scope(scope);
  try {
   const adapter = objectiveAdapter('objectives', q);
   scheduler.register(adapter);
   // Recovery runs before any new work is admitted, so a claim left behind by
   // a dead process is fenced before it can be mistaken for live work.
   const recovered = scheduler.recoverExpired();
   const queueRecovered = q.recoverExpired();
   if (recovered.recovered || queueRecovered.interrupted) {
    audit.append(scope, 'mission.recovered', { scheduler: recovered, queue: queueRecovered });
   }
   const results = await runScheduler(scheduler, [adapter], { maxRounds });
   for (const entry of results) {
    audit.append(scope, 'mission.attempt', {
     objectiveId: entry.claim.workId,
     fence: entry.claim.fence,
     outcome: entry.outcome.outcome,
     error: entry.outcome.error ?? null,
     decision: entry.decision?.state ?? 'lost'
    });
   }
   const settled = results.filter((r) => r.decision?.state === 'settled');
   for (const entry of settled) {
    audit.append(scope, 'mission.completed', { objectiveId: entry.claim.workId, fence: entry.claim.fence });
   }
   const dead = results.filter((r) => r.decision?.state === 'dead');
   for (const entry of dead) {
    audit.append(scope, 'mission.dead_lettered', {
     objectiveId: entry.claim.workId,
     fence: entry.claim.fence,
     reason: entry.decision?.reason ?? null,
     error: entry.outcome.error ?? null
    });
   }
   const report = {
    schema: 'eternyx-mission-run-v1',
    attempts: results.length,
    completed: settled.length,
    deadLettered: dead.length,
    auditValid: audit.verify().valid,
    schedulerValid: scheduler.verify().valid
   };
   audit.append(scope, 'mission.finished', report);
   return report;
  } finally {
   try { queue.close(); } catch { /* a live claim keeps the store open */ }
   try { scheduler.close(); } catch { /* already closed */ }
   audit.close();
  }
}
