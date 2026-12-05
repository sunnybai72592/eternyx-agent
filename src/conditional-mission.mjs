import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {validateMission,verifyLocalReceipt} from './core.mjs';
import {createGraphSession} from './graph.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const scopeOK=s=>exact(s,['actor','tenant'])&&label(s.actor)&&label(s.tenant);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const TTL=300000;
const fields=new Map([['math.sum',['sum']],['math.summary',['count','sum','min','max']],['text.stats',['characters','words','lines']],['text.find',['count']],['data.columnTotals',['rowCount']]]);
const operators=new Set(['eq','ne','lt','lte','gt','gte']);
const refOK=r=>exact(r,['taskId','field'])&&label(r.taskId)&&label(r.field);
const guardOK=g=>g===null||(exact(g,['ref','op','value'])&&refOK(g.ref)&&operators.has(g.op)&&int(g.value,-1000000000000,1000000000000));
function jsonCopy(v){
 let c,s;try{c=structuredClone(v);s=JSON.stringify(c);}catch{deny('BRANCH_INVALID_JSON');}
 if(typeof s!=='string'||Buffer.byteLength(s)>65536)deny('BRANCH_INPUT_LIMIT');
 const p=JSON.parse(s);if(!equal(p,c))deny('BRANCH_INVALID_JSON');return p;
}
function refs(t){return [...(t.kind==='literal'?[]:t.refs),...(t.when===null?[]:[t.when.ref])];}
function compile(plan){
 if(!exact(plan,['objective','tasks'])||typeof plan.objective!=='string'||!plan.objective.trim()||!plan.objective.isWellFormed()||Buffer.byteLength(plan.objective)>2000||!Array.isArray(plan.tasks)||plan.tasks.length<1||plan.tasks.length>8)deny('BRANCH_INVALID_PLAN');
 const byId=new Map();
 for(const t of plan.tasks){
  if(!t||!label(t.id)||byId.has(t.id)||!guardOK(t.when))deny('BRANCH_INVALID_TASK');
  if(t.kind==='literal'){
   if(!exact(t,['id','kind','tool','input','when']))deny('BRANCH_INVALID_TASK');
   validateMission({objective:plan.objective,tasks:[{id:t.id,tool:t.tool,input:t.input}]});
  }else if(t.kind==='derived'||t.kind==='exclusive-join'){
   if(!exact(t,['id','kind','tool','refs','when'])||!['math.sum','math.summary'].includes(t.tool)||!Array.isArray(t.refs)||t.refs.length<(t.kind==='exclusive-join'?2:1)||t.refs.length>8||!Array.from(t.refs).every(refOK))deny('BRANCH_INVALID_REFERENCE');
   if(t.kind==='exclusive-join'&&new Set(t.refs.map(r=>r.taskId)).size!==t.refs.length)deny('BRANCH_INVALID_JOIN');
  }else deny('BRANCH_INVALID_TASK');
  byId.set(t.id,t);
 }
 for(const t of plan.tasks)for(const r of refs(t)){
  const source=byId.get(r.taskId);
  if(!source||source.id===t.id||!fields.get(source.tool)?.includes(r.field))deny('BRANCH_INVALID_REFERENCE');
 }
 const visited=new Set(),waves=[];
 while(visited.size<plan.tasks.length){
  const ready=plan.tasks.filter(t=>!visited.has(t.id)&&refs(t).every(r=>visited.has(r.taskId)));
  if(!ready.length)deny('BRANCH_CYCLE');
  waves.push(ready);for(const t of ready)visited.add(t.id);
 }
 return waves;
}
function scalar(r,prior){
 const source=prior.get(r.taskId);
 if(!source||source.state!=='verified'||!Object.hasOwn(source.receipt.output,r.field))deny('BRANCH_SOURCE_UNVERIFIED');
 const v=source.receipt.output[r.field];if(!Number.isSafeInteger(v))deny('BRANCH_INVALID_SCALAR');return v;
}
function compare(a,op,b){
 switch(op){case 'eq':return a===b;case 'ne':return a!==b;case 'lt':return a<b;case 'lte':return a<=b;case 'gt':return a>b;case 'gte':return a>=b;default:deny('BRANCH_INVALID_GUARD');}
}
function decision(t,prior){
 const skip=(reason,guard)=>({id:t.id,state:'skipped',reason,guard,selectedRefs:[],task:null,receipt:null});
 let guard=null;
 if(t.when!==null){
  const g=t.when;
  if(prior.get(g.ref.taskId)?.state==='skipped')return skip('guard-source-skipped',{ref:g.ref,op:g.op,expected:g.value,actual:null,passed:null});
  const actual=scalar(g.ref,prior),passed=compare(actual,g.op,g.value);
  guard={ref:g.ref,op:g.op,expected:g.value,actual,passed};
  if(!passed)return skip('guard-false',guard);
 }
 let selectedRefs=[],input;
 if(t.kind==='literal')input=t.input;
 else{
  if(t.kind==='exclusive-join'){
   selectedRefs=t.refs.filter(r=>prior.get(r.taskId)?.state==='verified');
   if(selectedRefs.length!==1)deny('BRANCH_JOIN_CARDINALITY');
  }else{
   if(t.refs.some(r=>prior.get(r.taskId)?.state==='skipped'))return skip('dependency-skipped',guard);
   selectedRefs=t.refs;
  }
  const values=selectedRefs.map(r=>{const v=scalar(r,prior);if(!int(v,-1000000000,1000000000))deny('BRANCH_DERIVED_LIMIT');return v;});
  input={values};
 }
 return {id:t.id,state:'verified',reason:null,guard,selectedRefs,task:{id:t.id,tool:t.tool,input},receipt:null};
}
function resultFor(m,records){
 const body={schema:'eternyx-conditional-result-v1',reviewHash:hash(m),tasks:records,verifiedCount:records.filter(r=>r.state==='verified').length,skippedCount:records.filter(r=>r.state==='skipped').length,externalActions:false,modelUsed:false};
 return {...body,resultHash:hash(body)};
}
export function verifyConditionalResult(m,result,scope){
 try{
  if(!exact(m,['schema','scope','eventId','plan','limits'])||m.schema!=='eternyx-conditional-v1'||!scopeOK(scope)||!equal(m.scope,scope)||!label(m.eventId)||!exact(m.limits,['maxParallel','timeoutMs'])||m.limits.maxParallel!==2||!int(m.limits.timeoutMs,1,30000))return false;
  const waves=compile(jsonCopy(m.plan)),prior=new Map(),records=[];
  if(!Array.isArray(result?.tasks)||result.tasks.length!==m.plan.tasks.length)return false;
  for(const wave of waves)for(const t of wave){
   const expected=decision(t,prior),actual=result.tasks[records.length];
   if(expected.state==='verified'){
    if(!verifyLocalReceipt(expected.task,actual?.receipt))return false;
    expected.receipt=actual.receipt;
   }
   if(!equal(actual,expected))return false;
   prior.set(t.id,expected);records.push(expected);
  }
  return equal(result,resultFor(m,records));
 }catch{return false;}
}
// Pure, bounded, reviewed branching; no model, external effects or eval.
export function createConditionalMission({mode='locked',scope,clock=Date.now,timeoutMs=5000,maxRuns=8}={}){
 if(mode!=='local-rehearsal')deny('BRANCH_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function'||!int(timeoutMs,1,30000)||!int(maxRuns,1,16))deny('BRANCH_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();
 let active=null,closed=false,last=-1;
 function check(c){if(closed)deny('BRANCH_CLOSED');if(!equal(c,owner))deny('BRANCH_SCOPE_DENIED');}
 function now(){const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<last)deny('BRANCH_CLOCK');last=t;return t;}
 const view=e=>structuredClone(e.record);
 function get(c,id){check(c);const e=runs.get(id);if(!e)deny('BRANCH_RUN_DENIED');if(e.record.state==='awaiting_review'&&now()>=e.record.expiresAt)e.record.state='expired';return e;}
 function prepare(c,q){
  check(c);if(!exact(q,['eventId','plan'])||!label(q.eventId))deny('BRANCH_INVALID_REQUEST');
  const plan=jsonCopy(q.plan),waves=compile(plan);
  const manifest={schema:'eternyx-conditional-v1',scope:owner,eventId:q.eventId,plan,limits:{maxParallel:2,timeoutMs}},reviewHash=hash(manifest);
  if(events.has(q.eventId)){const e=get(c,events.get(q.eventId));if(e.record.reviewHash!==reviewHash)deny('BRANCH_EVENT_CONFLICT');return view(e);}
  if(runs.size>=maxRuns)deny('BRANCH_CAPACITY');
  const t=now(),record={id:randomUUID(),manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+TTL,result:null,error:null};
  runs.set(record.id,{record,waves,session:null});events.set(q.eventId,record.id);return structuredClone(record);
 }
 async function execute(c,q){
  if(!exact(q,['id','reviewHash','confirmation']))deny('BRANCH_INVALID_APPROVAL');
  const e=get(c,q.id),v=e.record;
  if(v.state!=='awaiting_review')deny('BRANCH_RUN_INACTIVE');
  if(q.reviewHash!==v.reviewHash||q.confirmation!=='APPROVE '+v.reviewHash||hash(v.manifest)!==v.reviewHash)deny('BRANCH_APPROVAL_REQUIRED');
  if(active)deny('BRANCH_BUSY');active=e;v.state='running';
  const prior=new Map(),records=[];
  try{
   for(const wave of e.waves){
    if(v.state==='cancelling')break;
    const remaining=v.expiresAt-now();if(remaining<=0)deny('BRANCH_EXPIRED');
    const decisions=wave.map(t=>decision(t,prior)),ready=decisions.filter(r=>r.state==='verified');
    if(ready.length){
     const graph={objective:v.manifest.plan.objective,tasks:ready.map(r=>({...r.task,dependsOn:[]}))};
     e.session=createGraphSession(graph,{context:{...owner,resource:'local-compute'},maxParallel:2,timeoutMs:Math.min(timeoutMs,remaining),clock:now});
     e.session.approve(hash(graph),Math.min(60000,remaining));
     const done=await e.session.execute();e.session=null;
     if(v.state==='cancelling')break;
     if(done.state!=='completed'||done.tasks.length!==ready.length||now()>=v.expiresAt)deny('BRANCH_WAVE_FAILED');
     for(let i=0;i<ready.length;i++){
      const r=ready[i],actual=done.tasks[i];
      if(actual.id!==r.id||actual.state!=='verified'||!verifyLocalReceipt(r.task,actual.receipt))deny('BRANCH_WAVE_FAILED');
      r.receipt=actual.receipt;
     }
    }
    for(const r of decisions){prior.set(r.id,r);records.push(r);}
   }
   if(v.state==='cancelling'){v.state='cancelled';return view(e);}
   if(now()>=v.expiresAt)deny('BRANCH_EXPIRED');
   const result=resultFor(v.manifest,records);
   if(!verifyConditionalResult(v.manifest,result,owner))deny('BRANCH_VERIFICATION_FAILED');
   v.result=result;v.state='completed';
  }catch(err){v.state=v.state==='cancelling'?'cancelled':'failed';v.error=v.state==='cancelled'?null:['BRANCH_JOIN_CARDINALITY','BRANCH_DERIVED_LIMIT','BRANCH_EXPIRED','BRANCH_WAVE_FAILED','BRANCH_VERIFICATION_FAILED'].includes(err.message)?err.message:'BRANCH_EXECUTION_FAILED';}
  finally{e.session=null;active=null;}
  return view(e);
 }
 function cancel(c,id){
  const e=get(c,id),v=e.record;
  if(v.state==='awaiting_review')v.state='cancelled';
  else if(v.state==='running'){v.state='cancelling';e.session?.cancel();}
  else if(v.state!=='cancelling')deny('BRANCH_RUN_INACTIVE');
  return view(e);
 }
 function close(){if(active)deny('BRANCH_BUSY');if(!closed){runs.clear();events.clear();closed=true;}}
 return Object.freeze({prepare,execute,cancel,inspect:(c,id)=>view(get(c,id)),verify:(c,id,result)=>{const v=get(c,id).record;return v.state==='completed'&&equal(v.result,result)&&verifyConditionalResult(v.manifest,result,owner);},status:c=>{check(c);return {active:!!active,retained:runs.size};},close});
}
