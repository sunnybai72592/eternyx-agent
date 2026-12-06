import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {openPrivateRuntimeQueue,missionDemoScope} from './private-runtime-queue.mjs';

const sample=JSON.parse(readFileSync(new URL('../examples/runtime-graph.json',import.meta.url),'utf8'));
const exact=(v,keys)=>v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validRecord=r=>/^demo-[0-9a-f-]{36}$/.test(r.manifest.eventId)&&r.manifest.priority===sample.priority&&isDeepStrictEqual(r.manifest.graph,sample.graph);
const routes=new Map([['list',[]],['prepare',[]],['inspect',['id']],['approve',['id','reviewHash','confirmation']],['cancel',['id']]]);
const expectedErrors=new Map([['OBJECTIVE_DENIED',404],['OBJECTIVE_INACTIVE',409],['OBJECTIVE_APPROVAL_REQUIRED',403],['OBJECTIVE_QUEUE_CAPACITY',409]]);
const error=(status,code)=>({status,body:{error:code}});
const ok=body=>({status:200,body});

// The browser can only submit the checked-in sample, and can never dispatch it.
export function openMissionDemo(path,clock){
 const store=openPrivateRuntimeQueue(path,clock);
 const jobs=store.scope(missionDemoScope);
 function handle(action,body){
  const keys=routes.get(action);
  if(!keys)return error(404,'NOT_FOUND');
  if(!exact(body,keys)||(keys.includes('id')&&(typeof body.id!=='string'||!idPattern.test(body.id))))return error(400,'MISSION_DEMO_REQUEST_INVALID');
  try{
   if(action==='prepare')return ok(jobs.submit({eventId:'demo-'+randomUUID(),priority:sample.priority,graph:sample.graph}));
    if(action==='list'){
     // The newest run is named explicitly so a reader can tell an earlier
     // run's record from the current one without comparing timestamps.
     // Creation order is the queue's own insertion order, so two runs prepared
     // in the same clock tick still have one exact newest member.
     const records=jobs.listByCreation().filter(validRecord).reverse();
     return ok({jobs:records.map(({id,state,createdAt})=>({id,state,createdAt})),latestId:records[0]?.id??null});
    }
   const job=jobs.inspect(body.id);
   if(!validRecord(job))return error(404,'OBJECTIVE_DENIED');
   if(action==='inspect')return ok(job);
   if(action==='approve')return ok(jobs.approve(body));
   return ok(jobs.cancel(body.id));
  }catch(e){
   const status=expectedErrors.get(e.message);
   return status?error(status,e.message):error(503,'MISSION_DEMO_UNAVAILABLE');
  }
 }
 return Object.freeze({handle,close:store.close});
}
