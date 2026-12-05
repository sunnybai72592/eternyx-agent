import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {validateMission,verifyLocalReceipt} from './core.mjs';
import {createGraphSession} from './graph.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const scopeOK=s=>exact(s,['actor','tenant'])&&label(s.actor)&&label(s.tenant);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const TTL=300000;
const fields=new Map([['math.sum',['sum']],['math.summary',['count','sum','min','max']],['text.stats',['characters','words','lines']],['text.find',['count']],['data.columnTotals',['rowCount']]]);
function copy(v){let s,c;try{c=structuredClone(v);s=JSON.stringify(c);}catch{deny('DATAFLOW_INVALID_JSON');}if(typeof s!=='string'||Buffer.byteLength(s)>65536)deny('DATAFLOW_INPUT_LIMIT');const p=JSON.parse(s);if(!equal(p,c))deny('DATAFLOW_INVALID_JSON');return p;}
function validatePlan(p){
 if(!exact(p,['objective','tasks'])||typeof p.objective!=='string'||!p.objective.trim()||!p.objective.isWellFormed()||Buffer.byteLength(p.objective)>2000||!Array.isArray(p.tasks)||p.tasks.length<1||p.tasks.length>8)deny('DATAFLOW_INVALID_PLAN');
 const byId=new Map();
 for(const t of p.tasks){
  if(!t||!label(t.id)||byId.has(t.id))deny('DATAFLOW_INVALID_TASK');
  if(t.kind==='literal'){
   if(!exact(t,['id','kind','tool','input']))deny('DATAFLOW_INVALID_TASK');
   validateMission({objective:p.objective,tasks:[{id:t.id,tool:t.tool,input:t.input}]});
  }else if(t.kind==='derived'){
   if(!exact(t,['id','kind','tool','refs'])||!['math.sum','math.summary'].includes(t.tool)||!Array.isArray(t.refs)||t.refs.length<1||t.refs.length>8||!Array.from(t.refs).every(ref=>exact(ref,['taskId','field'])&&label(ref.taskId)&&label(ref.field)))deny('DATAFLOW_INVALID_REFERENCE');
  }else deny('DATAFLOW_INVALID_TASK');
  byId.set(t.id,t);
 }
 for(const t of p.tasks)if(t.kind==='derived')for(const ref of t.refs){
  const from=byId.get(ref.taskId);
  if(!from||!fields.get(from.tool)?.includes(ref.field)||ref.taskId===t.id)deny('DATAFLOW_INVALID_REFERENCE');
 }
 const visited=new Set(),waves=[];
 while(visited.size<p.tasks.length){
  const ready=p.tasks.filter(t=>!visited.has(t.id)&&(t.kind==='literal'||t.refs.every(ref=>visited.has(ref.taskId))));
  if(!ready.length)deny('DATAFLOW_CYCLE');
  waves.push(ready);for(const t of ready)visited.add(t.id);
 }
 return waves;
}
function resolveTask(t,verified){
 if(t.kind==='literal')return {id:t.id,tool:t.tool,input:t.input};
 const values=t.refs.map(ref=>{
  const receipt=verified.get(ref.taskId);
  if(!receipt||!Object.hasOwn(receipt.output,ref.field))deny('DATAFLOW_SOURCE_UNVERIFIED');
  const value=receipt.output[ref.field];
  if(!integer(value,-1000000000,1000000000))deny('DATAFLOW_DERIVED_LIMIT');
  return value;
 });
 return {id:t.id,tool:t.tool,input:{values}};
}
function resultFor(m,records){
 const body={schema:'eternyx-native-dataflow-result-v1',reviewHash:hash(m),tasks:records,externalActions:false,modelUsed:false};
 return {...body,resultHash:hash(body)};
}
export function verifyDataflowResult(manifest,result,scope){
 try{
  if(!exact(manifest,['schema','scope','eventId','plan','limits'])||manifest.schema!=='eternyx-native-dataflow-v1'||!scopeOK(scope)||!equal(manifest.scope,scope)||!label(manifest.eventId)||!exact(manifest.limits,['maxParallel','timeoutMs'])||manifest.limits.maxParallel!==2||!integer(manifest.limits.timeoutMs,1,30000))return false;
  const waves=validatePlan(copy(manifest.plan)),verified=new Map(),records=[];
  if(!exact(result,['schema','reviewHash','tasks','externalActions','modelUsed','resultHash'])||!Array.isArray(result.tasks)||result.tasks.length!==manifest.plan.tasks.length)return false;
  for(const wave of waves)for(const t of wave){
   const v=result.tasks[records.length],task=resolveTask(t,verified);
   if(!exact(v,['id','task','receipt'])||v.id!==t.id||!equal(task,v.task)||!verifyLocalReceipt(task,v.receipt))return false;
   verified.set(t.id,v.receipt);records.push(v);
  }
  return equal(result,resultFor(manifest,records));
 }catch{return false;}
}
// Local pure computation only: the exact review permits bounded numeric
// transformations, not arbitrary expressions or inferred tool authority.
export function createNativeDataflow({mode='locked',scope,clock=Date.now,timeoutMs=5000,maxRuns=8}={}){
 if(mode!=='local-rehearsal')deny('DATAFLOW_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function'||!integer(timeoutMs,1,30000)||!integer(maxRuns,1,16))deny('DATAFLOW_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();
 let active=null,last=-1,closed=false;
 function check(c){if(closed)deny('DATAFLOW_CLOSED');if(!equal(c,owner))deny('DATAFLOW_SCOPE_DENIED');}
 function now(){const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<last)deny('DATAFLOW_INVALID_CLOCK');last=t;return t;}
 const view=e=>structuredClone(e.record);
 function get(c,id){check(c);const e=runs.get(id);if(!e)deny('DATAFLOW_RUN_DENIED');if(e.record.state==='awaiting_review'&&now()>=e.record.expiresAt)e.record.state='expired';return e;}
 function prepare(c,q){
  check(c);if(!exact(q,['eventId','plan'])||!label(q.eventId))deny('DATAFLOW_INVALID_REQUEST');
  const plan=copy(q.plan),waves=validatePlan(plan);
  const manifest={schema:'eternyx-native-dataflow-v1',scope:owner,eventId:q.eventId,plan,limits:{maxParallel:2,timeoutMs}},reviewHash=hash(manifest);
  if(events.has(q.eventId)){const e=get(c,events.get(q.eventId));if(e.record.reviewHash!==reviewHash)deny('DATAFLOW_EVENT_CONFLICT');return view(e);}
  if(runs.size>=maxRuns)deny('DATAFLOW_CAPACITY');
  const t=now(),record={id:randomUUID(),manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+TTL,result:null,error:null};
  runs.set(record.id,{record,waves,session:null});events.set(q.eventId,record.id);return structuredClone(record);
 }
 async function execute(c,q){
  if(!exact(q,['id','reviewHash','confirmation']))deny('DATAFLOW_INVALID_APPROVAL');
  const e=get(c,q.id),v=e.record;
  if(v.state!=='awaiting_review')deny('DATAFLOW_RUN_INACTIVE');
  if(q.reviewHash!==v.reviewHash||q.confirmation!=='APPROVE '+v.reviewHash||hash(v.manifest)!==v.reviewHash)deny('DATAFLOW_APPROVAL_REQUIRED');
  if(active)deny('DATAFLOW_BUSY');
  active=e;v.state='running';const verified=new Map(),records=[];
  try{
   for(const wave of e.waves){
    if(v.state==='cancelling')break;
    const remaining=v.expiresAt-now();if(remaining<=0)deny('DATAFLOW_EXPIRED');
    const tasks=wave.map(t=>resolveTask(t,verified));
    validateMission({objective:v.manifest.plan.objective,tasks});
    const graph={objective:v.manifest.plan.objective,tasks:tasks.map(t=>({...t,dependsOn:[]}))};
    e.session=createGraphSession(graph,{context:{...owner,resource:'local-compute'},maxParallel:2,timeoutMs:Math.min(timeoutMs,remaining),clock:now});
    e.session.approve(hash(graph),Math.min(remaining,60000));
    const done=await e.session.execute();e.session=null;
    if(v.state==='cancelling')break;
    if(done.state!=='completed'||done.tasks.length!==tasks.length||now()>=v.expiresAt)deny('DATAFLOW_WAVE_FAILED');
    for(let i=0;i<tasks.length;i++){
     const task=tasks[i],r=done.tasks[i];
     if(r.id!==task.id||r.state!=='verified'||!verifyLocalReceipt(task,r.receipt))deny('DATAFLOW_WAVE_FAILED');
     verified.set(task.id,r.receipt);records.push({id:task.id,task,receipt:r.receipt});
    }
   }
   if(v.state==='cancelling'){v.state='cancelled';return view(e);}
   if(now()>=v.expiresAt)deny('DATAFLOW_EXPIRED');
   const result=resultFor(v.manifest,records);
   if(!verifyDataflowResult(v.manifest,result,owner))deny('DATAFLOW_VERIFICATION_FAILED');
   v.result=result;v.state='completed';
  }catch(err){v.state=v.state==='cancelling'?'cancelled':'failed';v.error=v.state==='cancelled'?null:['DATAFLOW_DERIVED_LIMIT','DATAFLOW_EXPIRED','DATAFLOW_WAVE_FAILED','DATAFLOW_VERIFICATION_FAILED'].includes(err.message)?err.message:'DATAFLOW_EXECUTION_FAILED';}
  finally{e.session=null;active=null;}
  return view(e);
 }
 function cancel(c,id){
  const e=get(c,id),v=e.record;
  if(v.state==='awaiting_review')v.state='cancelled';
  else if(v.state==='running'){v.state='cancelling';e.session?.cancel();}
  else if(v.state!=='cancelling')deny('DATAFLOW_RUN_INACTIVE');
  return view(e);
 }
 function close(){if(active)deny('DATAFLOW_BUSY');if(!closed){closed=true;runs.clear();events.clear();}}
 return Object.freeze({prepare,execute,cancel,inspect:(c,id)=>view(get(c,id)),verify:(c,id,result)=>{const v=get(c,id).record;return v.state==='completed'&&equal(v.result,result)&&verifyDataflowResult(v.manifest,result,owner);},status:c=>{check(c);return {active:!!active,retained:runs.size};},close});
}
