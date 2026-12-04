import { randomUUID } from 'node:crypto';
import { createMissionSession } from './mission-session.mjs';

const deny = code => { throw new Error(code); };
const terminal = new Set(['completed','failed','unsupported','cancelled']);
const integer = (value,min,max) => Number.isSafeInteger(value)&&value>=min&&value<=max;
const label = value => typeof value==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

// Local, single trusted owner. Concurrent planning I/O, not parallel CPU
// execution. No background service, identity authentication or persistence.
export function createWorkforce({adapter,context,maxParallel=2,maxRetained=16,clock=Date.now}={}) {
  if(!integer(maxParallel,1,4)||!integer(maxRetained,maxParallel,32))deny('INVALID_WORKFORCE_LIMIT');
  if(!adapter||typeof adapter.generate!=='function')deny('MODEL_NOT_CONFIGURED');
  if(!context||Object.getPrototypeOf(context)!==Object.prototype||Object.keys(context).length!==3||
     !label(context.actor)||!label(context.tenant)||context.resource!=='local-compute')deny('INVALID_SCOPE');
  const owner=structuredClone(context);
  const records=new Map();
  const queue=[];
  let active=0;
  function lookup(id) {
    const rec=records.get(id);
    if(!rec)deny('MISSION_NOT_FOUND');
    return rec;
  }
  function view(rec) {
    return structuredClone({id:rec.id,priority:rec.priority,objective:rec.objective,
      state:rec.queued?'queued':rec.session.snapshot().state,session:rec.session.snapshot()});
  }
  function settle(rec) {
    if(rec.settled)return;
    rec.settled=true;
    rec.resolve(view(rec));
  }
  function pump() {
    while(active<maxParallel&&queue.length) {
      const rec=queue.shift();
      rec.queued=false;
      rec.running=true;
      active++;
      // Keep the slot until the underlying provider actually settles, even
      // when its mission was cancelled. Never oversubscribe after cancellation.
      void (async()=>{
        try {
          await rec.session.prepare(rec.objective);
        } finally {
          rec.running=false;
          active--;
          settle(rec);
          pump();
        }
      })().catch(()=>{/* prepare normally converts provider errors into failed state */});
    }
  }
  function submit(objective,{priority=0}={}) {
    if(typeof objective!=='string'||!objective.trim()||objective.length>2000)deny('INVALID_OBJECTIVE');
    if(!integer(priority,0,2))deny('INVALID_PRIORITY');
    if(records.size>=maxRetained)deny('WORKFORCE_CAPACITY');
    const id=randomUUID();
    const session=createMissionSession({adapter,context:owner,clock});
    let resolve;
    const ready=new Promise(r=>{resolve=r;});
    const rec={id,objective,priority,session,ready,resolve,queued:true,running:false,settled:false};
    records.set(id,rec);
    const i=queue.findIndex(other=>other.priority<priority);
    if(i<0)queue.push(rec);else queue.splice(i,0,rec);
    pump();
    return view(rec);
  }
  function cancel(id) {
    const rec=lookup(id);
    rec.session.cancel();
    if(rec.queued) {
      const i=queue.indexOf(rec);
      if(i>=0)queue.splice(i,1);
      rec.queued=false;
      settle(rec);
    }
    // A running cancelled session is visible immediately; waitForPlan
    // settles only when the underlying call has released its slot.
    return view(rec);
  }
  function approve(id,reviewHash,ttlMs) {
    const rec=lookup(id);
    rec.session.approve(reviewHash,ttlMs);
    return view(rec);
  }
  function execute(id) {
    const rec=lookup(id);
    rec.session.execute();
    return view(rec);
  }
  function forget(id) {
    const rec=lookup(id);
    if(rec.running||rec.queued||!terminal.has(rec.session.snapshot().state))deny('MISSION_NOT_TERMINAL');
    records.delete(id);
  }
  function status() {
    return {activePlanning:active,queued:queue.length,retained:records.size,maxParallel,maxRetained,
      missions:[...records.values()].map(view)};
  }
  return Object.freeze({submit,inspect:id=>view(lookup(id)),waitForPlan:id=>lookup(id).ready.then(()=>view(lookup(id))),cancel,approve,execute,forget,status});
}
