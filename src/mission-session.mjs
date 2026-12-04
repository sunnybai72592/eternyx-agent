import { createHash, randomUUID } from 'node:crypto';
import { createPlanner } from './planner.mjs';
import { createMissionRuntime } from './core.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const deny = code => { throw new Error(code); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const copy = value => structuredClone(value);

// One trusted local operator, one mission per session. No authenticated service
// boundary or persistent storage. The provider can propose but cannot approve.
export function createMissionSession({ adapter, context, clock = Date.now } = {}) {
  if (!context || Object.getPrototypeOf(context)!==Object.prototype ||
      Object.keys(context).length!==3 || !label(context.actor) ||
      !label(context.tenant) || context.resource!=='local-compute') deny('INVALID_SCOPE');
  const owner = {actor:context.actor,tenant:context.tenant,resource:context.resource};
  const planner = createPlanner(adapter);
  const runtime = createMissionRuntime({clock});
  const id = randomUUID();
  let state = 'new', proposed = null, reviewHash = null, grant = null;
  let result = null, failure = null, unsupported = null;
  const snapshot = () => copy({id,state,mission:proposed,reviewHash,
    expiresAt:grant?.expiresAt ?? null,result,failure,unsupported});
  const requireState = expected => { if(state!==expected)deny('INVALID_MISSION_STATE'); };
  async function prepare(objective) {
    requireState('new');
    state='planning';
    try {
      const plan = await planner.plan(objective);
      // Cancellation cannot stop arbitrary provider code already running, but
      // the late response must never revive the mission.
      if(state==='cancelled') return snapshot();
      if(plan.status==='unsupported'){
        unsupported=plan.reason;state='unsupported';
      } else {
        proposed=copy(plan.mission);reviewHash=hash(proposed);state='awaiting_review';
      }
    } catch {
      if(state!=='cancelled'){state='failed';failure='PLANNING_FAILED';}
    }
    return snapshot();
  }
  function approve(expectedHash, ttlMs=60000) {
    requireState('awaiting_review');
    if(typeof expectedHash!=='string'||expectedHash!==reviewHash)deny('REVIEW_MISMATCH');
    grant=runtime.approve(owner,proposed,ttlMs);
    state='approved';
    return snapshot();
  }
  function execute() {
    requireState('approved');
    state='executing';
    try{
      result=runtime.execute(owner,grant.grantId,proposed);
      if(result.status!=='completed'||result.receipts.length!==proposed.tasks.length||
         result.authorization.missionHash!==reviewHash||
         !result.receipts.every(r=>r.status==='verified'))deny('VERIFICATION_FAILED');
      state='completed';
    }catch(e){
      result=null;state='failed';failure=e instanceof Error&&e.message==='GRANT_EXPIRED'?'GRANT_EXPIRED':'EXECUTION_FAILED';
    }
    return snapshot();
  }
  function cancel() {
    if(!['new','planning','awaiting_review','approved'].includes(state))deny('INVALID_MISSION_STATE');
    if(state==='approved'){
      try{runtime.revoke(owner,grant.grantId);}
      catch(e){if(!(e instanceof Error)||e.message!=='GRANT_EXPIRED')throw e;}
    }
    state='cancelled';
    return snapshot();
  }
  return Object.freeze({prepare,approve,execute,cancel,snapshot});
}
