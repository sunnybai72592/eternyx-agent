// Standalone Worker module. Do not attach the Static Assets router: it omits ctx.access.
const windowMs=300_000;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digest=/^[0-9a-f]{64}$/;
const email=/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const hostname=/^eternyx-agent-private-staging\.[a-z0-9-]+\.workers\.dev$/;
const baseHeaders={
 'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
 'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex, nofollow',
 'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=()'
};
const encode=s=>new TextEncoder().encode(s);
const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encode(JSON.stringify(value)))),b=>b.toString(16).padStart(2,'0')).join('');
const reply=(status,value,type='application/json; charset=utf-8')=>new Response(type.startsWith('application/json')?JSON.stringify(value):value,{status,headers:{...baseHeaders,'Content-Type':type}});
const deny=(status,error)=>reply(status,{error});
const exact=(x,k)=>x!==null&&typeof x==='object'&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===k.length&&k.every(key=>Object.hasOwn(x,key));
const sample=()=>({objective:'Verify two sample calculations in dependency order',tasks:[
 {id:'total',tool:'math.sum',input:{values:[12,25,8]},dependsOn:[]},
 {id:'check',tool:'math.sum',input:{values:[40,5]},dependsOn:['total']}
]});
function settings(env,now){
 if(!['admission','evidence','active'].includes(env.STAGING_PHASE)||!hostname.test(env.STAGING_HOST??'')||!digest.test(env.ACCESS_AUD??'')||!env.STAGE_DB)return null;
 if(typeof env.STAGING_ALLOW_EMAILS!=='string'||env.STAGING_ALLOW_EMAILS.length>512)return null;
 const allow=env.STAGING_ALLOW_EMAILS.split(',').map(x=>x.trim().toLowerCase());
 if(allow.length>2||new Set(allow).size!==allow.length||!allow.every(x=>email.test(x)))return null;
 if(env.STAGING_PHASE==='admission')return {url:'https://'+env.STAGING_HOST,active:false,allow};
 if(env.STAGING_PHASE==='evidence')return env.STAGING_EXPIRES_AT===undefined?{url:'https://'+env.STAGING_HOST,active:false,evidence:true,allow}:null;
 const end=Number(env.STAGING_EXPIRES_AT);
 if(!Number.isSafeInteger(end)||end<=now||end>now+86_400_000)return null;
 return {url:'https://'+env.STAGING_HOST,active:true,allow};
}
const boundedInteger=(value,max)=>Number.isSafeInteger(value)&&Math.abs(value)<=max;
const validTotals=x=>exact(x,['values','expected'])&&Array.isArray(x.values)&&x.values.length>=1&&x.values.length<=24&&
 x.values.every(v=>boundedInteger(v,1_000_000))&&boundedInteger(x.expected,24_000_000);
const validText=x=>exact(x,['text','expectedWords'])&&typeof x.text==='string'&&x.text.length>=1&&x.text.length<=240&&
 /^[\x20-\x7e\t\n\r]+$/.test(x.text)&&x.text.trim().length>0&&boundedInteger(x.expectedWords,240)&&x.expectedWords>=0;
const validCombined=x=>exact(x,['values','expected','text','expectedWords'])&&
 validTotals({values:x.values,expected:x.expected})&&validText({text:x.text,expectedWords:x.expectedWords});
// Immutable-at-runtime, source-reviewed registry. Tool IDs are pinned to v1 by the existing mission schemas.
// No public registration, dynamic import, network, executable input or arbitrary dispatch.
const registryVersion='eternyx-stage-capabilities-v1';
const comparisonOutput=o=>exact(o,['actual','expected','difference','matches'])&&Number.isSafeInteger(o.actual)&&Number.isSafeInteger(o.expected)&&o.difference===o.actual-o.expected&&o.matches===(o.actual===o.expected);
const checkTypes=['math.compare-total','text.compare-words'];
const registry=new Map([
 ['math.sum',{
  description:'Sum a bounded list of signed whole numbers',inputContract:{values:{type:'integer-array',minItems:1,maxItems:24,min:-1000000,max:1000000}},
  outputContract:{sum:'integer'},dependencyTypes:[],minDependencies:0,maxDependencies:0,
  validate:i=>exact(i,['values'])&&validTotals({values:i.values,expected:0}),
  weight:t=>1+Math.ceil(t.input.values.length/8),
  execute:(t,deps)=>({input:t.input,output:{sum:t.input.values.reduce((s,n)=>s+n,0)}}),
  verify:o=>exact(o,['sum'])&&boundedInteger(o.sum,24000000)
 }],
 ['text.stats',{
  description:'Count characters, whitespace-delimited words and lines',inputContract:{text:{type:'ascii-string',minLength:1,maxLength:240,nonBlank:true}},
  outputContract:{characters:'integer',words:'integer',lines:'integer'},dependencyTypes:[],minDependencies:0,maxDependencies:0,
  validate:i=>exact(i,['text'])&&validText({text:i.text,expectedWords:0}),
  weight:t=>1+Math.ceil(t.input.text.length/80),
  execute:t=>{const text=t.input.text;return {input:t.input,output:{characters:text.length,words:text.trim().split(/\s+/).length,lines:text.split(/\r\n|\r|\n/).length}};},
  verify:o=>exact(o,['characters','words','lines'])&&boundedInteger(o.characters,240)&&o.characters>=1&&boundedInteger(o.words,240)&&o.words>=1&&boundedInteger(o.lines,241)&&o.lines>=1
 }],
 ['math.compare-total',{
  description:'Compare a verified sum with an expected total',inputContract:{expected:{type:'integer',min:-24000000,max:24000000}},
  outputContract:{actual:'integer',expected:'integer',difference:'integer',matches:'boolean'},dependencyTypes:['math.sum'],minDependencies:1,maxDependencies:1,
  validate:i=>exact(i,['expected'])&&boundedInteger(i.expected,24000000),weight:()=>1,
  execute:(t,deps)=>{const actual=deps[0].receipt.output.sum,{expected}=t.input;
   return {input:{expected,dependency:deps[0].receipt.outputHash},output:{actual,expected,difference:actual-expected,matches:actual===expected}};},
  verify:o=>comparisonOutput(o)&&boundedInteger(o.actual,24000000)&&boundedInteger(o.expected,24000000)
 }],
 ['text.compare-words',{
  description:'Compare a verified word count with an expected count',inputContract:{expectedWords:{type:'integer',min:0,max:240}},
  outputContract:{actual:'integer',expected:'integer',difference:'integer',matches:'boolean'},dependencyTypes:['text.stats'],minDependencies:1,maxDependencies:1,
  validate:i=>exact(i,['expectedWords'])&&boundedInteger(i.expectedWords,240)&&i.expectedWords>=0,weight:()=>1,
  execute:(t,deps)=>{const actual=deps[0].receipt.output.words,expected=t.input.expectedWords;
   return {input:{expectedWords:expected,dependency:deps[0].receipt.outputHash},output:{actual,expected,difference:actual-expected,matches:actual===expected}};},
  verify:o=>comparisonOutput(o)&&boundedInteger(o.actual,240)&&o.actual>=1&&boundedInteger(o.expected,240)&&o.expected>=0
 }],
 ['mission.summarize-checks',{
  description:'Summarize one to four verified comparisons',inputContract:{},
  outputContract:{checks:'array of {id,matches}',allMatch:'boolean'},dependencyTypes:checkTypes,minDependencies:1,maxDependencies:4,
  validate:i=>exact(i,[]),weight:t=>1+Math.ceil(t.dependsOn.length/2),
  execute:(t,deps)=>{const checks=deps.map(x=>({id:x.id,matches:x.receipt.output.matches}));
   return {input:{dependencies:deps.map(x=>({id:x.id,outputHash:x.receipt.outputHash}))},output:{checks,allMatch:checks.every(x=>x.matches)}};},
  verify:o=>exact(o,['checks','allMatch'])&&Array.isArray(o.checks)&&o.checks.length>=1&&o.checks.length<=4&&o.checks.every(x=>exact(x,['id','matches'])&&typeof x.id==='string'&&typeof x.matches==='boolean')&&o.allMatch===o.checks.every(x=>x.matches)
 }]
]);
function validateCapability(task,types,legacySample=false){
 const cap=registry.get(task.tool);
 if(!cap||!cap.validate(task.input))return false;
 // The fixed legacy sample's second sum carries an ordering-only dependency.
 // Never expose that exception to custom graphs.
 if(legacySample&&task.id==='check'&&task.tool==='math.sum')return types.length===1&&types[0]==='math.sum';
 return types.length>=cap.minDependencies&&types.length<=cap.maxDependencies&&types.every(x=>cap.dependencyTypes.includes(x));
}
export function capabilityCatalog(){
 return {schema:registryVersion,registration:'source-review-only',requiresApproval:true,
  limits:{maxTasks:6,maxDependencies:4,maxRequestBytes:1024,maxTasksPerCheckpointTick:2,maxWaveWorkUnits:5},
  capabilities:Array.from(registry,([id,c])=>({id,version:1,description:c.description,input:structuredClone(c.inputContract),output:structuredClone(c.outputContract),
   dependencies:{allowed:[...c.dependencyTypes],min:c.minDependencies,max:c.maxDependencies},
   permissions:{network:false,filesystem:false,credentials:false,externalActions:false,modelCalls:false},deterministic:true,offlineVerifier:'eternyx-stage-receipt-v1'}))};
}
export function preflightCapabilityGraph(graph){
 if(!validComposed(graph)||encode(JSON.stringify(graph)).length>1024)return {valid:false,code:'INVALID_GRAPH',registry:registryVersion};
 return {valid:true,registry:registryVersion,requiresApproval:true,taskCount:graph.tasks.length,
  totalWorkUnits:graph.tasks.reduce((n,t)=>n+registry.get(t.tool).weight(t),0),
  tasks:graph.tasks.map(t=>({id:t.id,tool:t.tool,version:1,dependsOn:[...t.dependsOn],workUnits:registry.get(t.tool).weight(t)})),
  externalActions:false};
}
// Ordered, typed dependency graph. Registry validation is the sole custom-graph tool contract.
function validComposed(x){
 if(!exact(x,['objective','tasks'])||typeof x.objective!=='string'||x.objective.length<1||x.objective.length>100||
 !/^[\x20-\x7e]+$/.test(x.objective)||!x.objective.trim()||!Array.isArray(x.tasks)||x.tasks.length<1||x.tasks.length>6)return false;
 const known=new Map();
 for(const t of x.tasks){
  if(!exact(t,['id','tool','input','dependsOn'])||typeof t.id!=='string'||!/^[a-z][a-z0-9-]{0,19}$/.test(t.id)||known.has(t.id)||
   !Array.isArray(t.dependsOn)||t.dependsOn.length>4||new Set(t.dependsOn).size!==t.dependsOn.length||
   !t.dependsOn.every(id=>typeof id==='string'&&known.has(id)))return false;
  const dep=t.dependsOn.map(id=>known.get(id));
  if(!validateCapability(t,dep))return false;
  known.set(t.id,t.tool);
 }
 return true;
}
// Versioned, deliberately restricted English intent compiler. No model, eval or network.
export function planObjective(request){
 const invalid=()=>({supported:false,code:'UNSUPPORTED_OBJECTIVE',examples:[
  'Sum 12, -5, 8','Verify total 12, -5, 8 equals 15','Count words in "alpha beta"',
  'Verify word count of "alpha beta" equals 2','Verify total 1, 2 equals 3; verify word count of "alpha beta" equals 2'
 ]});
 if(!exact(request,['objective'])||typeof request.objective!=='string'||request.objective.length<1||request.objective.length>600||!/^[\x20-\x7e]+$/.test(request.objective))return invalid();
 const source=request.objective.trim();
 // Split only outside quoted text. Reject unbalanced quotes and empty clauses.
 const clauses=[];let quoted=false,start=0;
 for(let i=0;i<source.length;i++){
  if(source[i]==='"')quoted=!quoted;
  if(source[i]===';'&&!quoted){clauses.push(source.slice(start,i).trim());start=i+1;}
 }
 if(quoted)return invalid();
 clauses.push(source.slice(start).trim());
 if(clauses.length>2||clauses.some(x=>!x))return invalid();
 const tasks=[],checks=[],intents=[];
 const parseNumbers=s=>{
  const parts=s.split(',').map(x=>x.trim());
  if(parts.length>24||!parts.every(x=>/^-?[0-9]{1,8}$/.test(x)))return null;
  const values=parts.map(Number);
  return validTotals({values,expected:0})?values:null;
 };
 for(const [i,clause] of clauses.entries()){
  const suffix=String(i+1);
  let m,values,expected,text,checkId;
  if((m=/^verify total ([-0-9, ]+) equals (-?[0-9]{1,8})$/i.exec(clause))||
     (m=/^sum ([-0-9, ]+)$/i.exec(clause))){
   values=parseNumbers(m[1]);if(!values)return invalid();
   const id='sum-'+suffix;
   tasks.push({id,tool:'math.sum',input:{values},dependsOn:[]});
   if(m[2]!==undefined){
    expected=Number(m[2]);if(!boundedInteger(expected,24_000_000))return invalid();
    checkId='total-check-'+suffix;
    tasks.push({id:checkId,tool:'math.compare-total',input:{expected},dependsOn:[id]});
    checks.push(checkId);intents.push('verify-total');
   }else intents.push('sum');
  }else if((m=/^verify word count of "([^"]+)" equals ([0-9]{1,3})$/i.exec(clause))||
           (m=/^count words in "([^"]+)"$/i.exec(clause))){
   text=m[1];expected=m[2]===undefined?0:Number(m[2]);
   if(!validText({text,expectedWords:expected}))return invalid();
   const id='stats-'+suffix;
   tasks.push({id,tool:'text.stats',input:{text},dependsOn:[]});
   if(m[2]!==undefined){
    checkId='word-check-'+suffix;
    tasks.push({id:checkId,tool:'text.compare-words',input:{expectedWords:expected},dependsOn:[id]});
    checks.push(checkId);intents.push('verify-words');
   }else intents.push('text-stats');
  }else return invalid();
 }
 if(checks.length>1)tasks.push({id:'report',tool:'mission.summarize-checks',input:{},dependsOn:checks});
 // Original free text is not stored as a separate field. Exact interpreted inputs are reviewed.
 const graph={objective:'Objective plan: '+intents.join(' + '),tasks};
 const graphBytes=encode(JSON.stringify(graph)).length;
 if(!validComposed(graph)||graphBytes>1024)return {supported:false,code:'PLAN_TOO_LARGE'};
 return {supported:true,planner:'bounded-english-v1',intents,graph,limits:{taskCount:tasks.length,graphBytes,externalActions:false,modelCalls:0},requiresApproval:true};
}
const jobKind=row=>row.composed_input!=null?'composed':row.combined_input!=null?'combined':row.text_input!=null?'text':row.totals_input!=null?'totals':'sample';
function jobGraph(row){
 if(row.composed_input!=null){
  if(row.combined_input!=null||row.text_input!=null||row.totals_input!=null)throw Error('AMBIGUOUS_MISSION');
  const input=JSON.parse(row.composed_input);
  if(!validComposed(input))throw Error('INVALID_COMPOSED');
  return input;
 }
 if(row.combined_input!=null){
  if(row.totals_input!=null||row.text_input!=null)throw Error('AMBIGUOUS_MISSION');
  const input=JSON.parse(row.combined_input);
  if(!validCombined(input))throw Error('INVALID_COMBINED');
  return {objective:'Verify numeric totals and text metrics together',tasks:[
   {id:'total',tool:'math.sum',input:{values:input.values},dependsOn:[]},
   {id:'stats',tool:'text.stats',input:{text:input.text},dependsOn:[]},
   {id:'reconcile',tool:'math.compare-total',input:{expected:input.expected},dependsOn:['total']},
   {id:'check-words',tool:'text.compare-words',input:{expectedWords:input.expectedWords},dependsOn:['stats']},
   {id:'summary',tool:'mission.summarize-checks',input:{},dependsOn:['reconcile','check-words']}
  ]};
 }
 if(row.text_input!=null){
  if(row.totals_input!=null)throw Error('AMBIGUOUS_MISSION');
  const input=JSON.parse(row.text_input);
  if(!validText(input))throw Error('INVALID_TEXT');
  return {objective:'Analyze synthetic text and verify its expected word count',tasks:[
   {id:'stats',tool:'text.stats',input:{text:input.text},dependsOn:[]},
   {id:'check-words',tool:'text.compare-words',input:{expectedWords:input.expectedWords},dependsOn:['stats']}
  ]};
 }
 if(row.totals_input==null)return sample();
 const input=JSON.parse(row.totals_input);
 if(!validTotals(input))throw Error('INVALID_TOTALS');
 return {objective:'Reconcile a list of numbers against an expected total',tasks:[
  {id:'total',tool:'math.sum',input:{values:input.values},dependsOn:[]},
  {id:'reconcile',tool:'math.compare-total',input:{expected:input.expected},dependsOn:['total']}
 ]};
}
const manifest=r=>({schema:'eternyx-stage-'+jobKind(r)+'-v1',id:r.id,ownerBinding:r.owner,expiresAt:r.expires_at,graph:jobGraph(r)});
const first=(db,s,...params)=>db.prepare(s).bind(...params).first();
const all=async(db,s,...params)=>(await db.prepare(s).bind(...params).all()).results;
const run=(db,s,...params)=>db.prepare(s).bind(...params).run();
// The same deterministic tool registry serves sequential and concurrent execution.
async function executeReceipt(task,tasks,legacySample=false){
 const cap=registry.get(task.tool);
 const deps=task.dependsOn.map(id=>tasks.find(t=>t.id===id));
 if(!cap||deps.some(x=>!x)||!validateCapability(task,deps.map(x=>x.receipt.tool),legacySample))throw Error('INVALID_TOOL_CONTRACT');
 for(const dep of deps){
  const upstream=registry.get(dep.receipt.tool);
  if(!upstream||!upstream.verify(dep.receipt.output)||await hash(dep.receipt.output)!==dep.receipt.outputHash)throw Error('INVALID_DEPENDENCY_RECEIPT');
 }
 const {input,output}=cap.execute(task,deps);
 if(!cap.verify(output))throw Error('INVALID_OUTPUT_CONTRACT');
 return {id:task.id,state:'verified',receipt:{tool:task.tool,inputHash:await hash(input),output,outputHash:await hash(output)}};
}
async function taskReceipts(row,limit=6){
 const m=manifest(row);
 if(await hash(m)!==row.review_hash)throw Error('REVIEW_INTEGRITY');
 const finished=new Set(),tasks=[];
 for(const task of m.graph.tasks.slice(0,limit)){
  if(!task.dependsOn.every(id=>finished.has(id)))throw Error('INVALID_DEPENDENCY');
  tasks.push(await executeReceipt(task,tasks,jobKind(row)==='sample'));
  finished.add(task.id);
 }
 return tasks;
}
async function assembleResult(row,tasks){
 const core={schema:'eternyx-stage-'+jobKind(row)+'-result-v1',jobId:row.id,reviewHash:row.review_hash,tasks,externalActions:false};
 return {...core,resultHash:await hash(core)};
}
async function results(row){return assembleResult(row,await taskReceipts(row));}
// Preserve a canonical prefix: never leapfrog a blocked task, even if a later
// independent task is ready. Only already verified dependencies enter a wave.
export function selectReadyWave(graph,verified,budget=2){
 if(!Number.isSafeInteger(budget)||budget<1||budget>2)throw Error('WAVE_BUDGET');
 const done=new Set(verified.map(t=>t.id)),wave=[];
 for(const task of graph.tasks.slice(verified.length)){
  if(wave.length>=budget||!task.dependsOn.every(id=>done.has(id)))break;
  wave.push(task);
 }
 return wave;
}
function workforceMode(env){
 if(env.STAGING_ADAPTIVE!==undefined)return env.STAGING_ADAPTIVE==='1'&&env.STAGING_PARALLEL==='1'&&env.STAGING_CHECKPOINTS==='1'?'adaptive':'locked';
 if(env.STAGING_PARALLEL===undefined)return env.STAGING_CHECKPOINTS==='1'?'sequential':env.STAGING_CHECKPOINTS===undefined?'legacy':'locked';
 return env.STAGING_PARALLEL==='1'&&env.STAGING_CHECKPOINTS==='1'?'concurrent':'locked';
}
const checkpointModes=['sequential','concurrent','adaptive'];
const reserveMs=5000, tickIntervalMs=60000, invocationBudgetMs=5000;
const concurrentMode=mode=>mode==='concurrent'||mode==='adaptive';
// Relative work units are deterministic policy weights, not measured CPU cost.
function taskWeight(task){
 const cap=registry.get(task.tool);
 if(!cap)throw Error('UNKNOWN_WORK');
 return cap.weight(task);
}
export function adaptiveDecision(graph,verified,budget,now,deadline){
 if(!Number.isSafeInteger(now)||!Number.isSafeInteger(deadline))throw Error('INVALID_CLOCK');
 const remaining=graph.tasks.length-verified.length;
 const estimatedTicks=Math.ceil(remaining/2);
 const estimatedHorizonMs=estimatedTicks?((estimatedTicks-1)*tickIntervalMs+reserveMs):0;
 const candidates=selectReadyWave(graph,verified,budget);
 let wave=candidates,reason='ready';
 if(remaining===0){wave=[];reason='complete';}
 else if(deadline-now<=reserveMs){wave=[];reason='deadline-reserve';}
 else if(candidates.length>1&&candidates.reduce((sum,t)=>sum+taskWeight(t),0)>5){wave=candidates.slice(0,1);reason='workload-cap';}
 else if(candidates.length===1)reason='single-ready';
 return {taskIds:wave.map(t=>t.id),workUnits:wave.reduce((sum,t)=>sum+taskWeight(t),0),
  reason,remainingTasks:remaining,estimatedTicks,estimatedHorizonMs,
  remainingMs:Math.max(0,deadline-now),fitsWindow:deadline-now>estimatedHorizonMs,
  maxWaveWorkUnits:5,maxTasksPerTick:2};
}
function effectiveDeadline(row,env,now){
 return Math.min(row.claimed_at==null?now+windowMs:row.claimed_at+windowMs,Number(env.STAGING_EXPIRES_AT));
}
async function advanceWave(row,saved,budget,mode,decision){
 const graph=manifest(row).graph;
 const wave=mode==='adaptive'?graph.tasks.slice(saved.length,saved.length+decision.taskIds.length):selectReadyWave(graph,saved,concurrentMode(mode)?budget:1);
 if(!wave.length)throw Error('WAVE_BLOCKED');
 // Pure JS arithmetic is synchronous; async digest operations can overlap.
 // allSettled waits for the entire cohort; no partial publication on failure.
 const outcomes=await Promise.allSettled(wave.map(task=>executeReceipt(task,saved,jobKind(row)==='sample')));
 if(outcomes.some(x=>x.status!=='fulfilled'))throw Error('WAVE_FAILED');
 return [...saved,...outcomes.map(x=>x.value)];
}
// Checkpoints contain only deterministic receipt prefixes, not credentials or new grants.
async function checkedPrefix(row){
 if(typeof row.checkpoint!=='string'||row.checkpoint.length>16384)throw Error('CHECKPOINT_INTEGRITY');
 const saved=JSON.parse(row.checkpoint),total=manifest(row).graph.tasks.length;
 if(!Array.isArray(saved)||saved.length>=total)throw Error('CHECKPOINT_INTEGRITY');
 const verified=await taskReceipts(row,saved.length);
 if(JSON.stringify(verified)!==row.checkpoint)throw Error('CHECKPOINT_INTEGRITY');
 return saved;
}
async function checkpointProgress(row,env,now){
 const saved=await checkedPrefix(row),graph=manifest(row).graph,mode=workforceMode(env);
 const decision=mode==='adaptive'?adaptiveDecision(graph,saved,2,now,effectiveDeadline(row,env,now)):null;
 return {completed:saved.length,total:graph.tasks.length,deadline:decision?effectiveDeadline(row,env,now):row.claimed_at+windowMs,
  mode,concurrencyLimit:concurrentMode(mode)?2:mode==='sequential'?1:0,
  nextWave:decision?decision.taskIds:mode==='locked'||mode==='legacy'?[]:selectReadyWave(graph,saved,concurrentMode(mode)?2:1).map(t=>t.id),
  ...(decision?{decision}:{})};
}
async function checkpointTick(db,env,clock,now,mode){
 // Verify migration before changing any row.
 await first(db,'SELECT checkpoint FROM agent_stage_jobs LIMIT 1');
 await run(db,"UPDATE agent_stage_jobs SET state='expired' WHERE state IN ('awaiting_review','approved') AND expires_at<=?",now);
 await run(db,"UPDATE agent_stage_jobs SET state='interrupted' WHERE state='running' AND claimed_at<=?",now-windowMs);
 let row=await first(db,"SELECT * FROM agent_stage_jobs WHERE state='running' AND checkpoint IS NOT NULL AND claimed_at>? ORDER BY claimed_at,id LIMIT 1",now-windowMs);
 if(!row&&mode==='adaptive'){
  // Bounded admission scan: skip jobs which cannot fit even the optimistic tick forecast.
  const candidates=await all(db,"SELECT * FROM agent_stage_jobs WHERE state='approved' AND expires_at>? ORDER BY created_at,id LIMIT 40",now);
  for(const candidate of candidates){
   let decision;
   try{
    const m=manifest(candidate);
    if(await hash(m)!==candidate.review_hash)continue;
    decision=adaptiveDecision(m.graph,[],2,now,effectiveDeadline(candidate,env,now));
   }catch{continue;}
   if(!decision.fitsWindow||!decision.taskIds.length)continue;
   const time=clock();
   if(!settings(env,time)?.active||workforceMode(env)!==mode||time-now>=invocationBudgetMs)return;
   if(!adaptiveDecision(manifest(candidate).graph,[],2,time,effectiveDeadline(candidate,env,time)).fitsWindow)continue;
   row=await first(db,"UPDATE agent_stage_jobs SET state='running',claimed_at=?,checkpoint='[]' WHERE id=? AND owner=? AND review_hash=? AND state='approved' AND expires_at>? RETURNING *",time,candidate.id,candidate.owner,candidate.review_hash,time);
   if(row)break;
  }
 }else if(!row)row=await first(db,"UPDATE agent_stage_jobs SET state='running',claimed_at=?1,checkpoint='[]' WHERE id=(SELECT id FROM agent_stage_jobs WHERE state='approved' AND expires_at>?1 ORDER BY created_at,id LIMIT 1) AND state='approved' AND expires_at>?1 RETURNING *",now);
 if(!row)return;
 for(let budget=2;budget>0;){
  if(mode==='adaptive'&&(clock()-now>=invocationBudgetMs||!settings(env,clock())?.active||workforceMode(env)!==mode))return;
  let saved,next,result;
  try{
   saved=await checkedPrefix(row);
   const total=manifest(row).graph.tasks.length;
   const decision=mode==='adaptive'?adaptiveDecision(manifest(row).graph,saved,budget,clock(),effectiveDeadline(row,env,clock())):null;
   if(decision&&!decision.taskIds.length)return;
   next=await advanceWave(row,saved,budget,mode,decision);
   budget-=next.length-saved.length;
   if(next.length===total)result=await assembleResult(row,next);
  }catch{
   // Integrity failure is terminal. Never silently reset or reapprove.
   await run(db,"UPDATE agent_stage_jobs SET state='interrupted' WHERE id=? AND owner=? AND state='running' AND claimed_at=? AND review_hash=? AND checkpoint=?",row.id,row.owner,row.claimed_at,row.review_hash,row.checkpoint);
   return;
  }
  const time=clock();
  if(!settings(env,time)?.active||workforceMode(env)!==mode||time>=row.claimed_at+windowMs|| (mode==='adaptive'&&(time-now>=invocationBudgetMs||effectiveDeadline(row,env,time)-time<=reserveMs)))return;
  // One durable transition wins per prefix; concurrent invocations can recompute pure
  // arithmetic, but cannot append duplicate receipts or overwrite a cancelled job.
  const updated=result
   ?await first(db,"UPDATE agent_stage_jobs SET state='completed',result=?,checkpoint=NULL WHERE id=? AND owner=? AND state='running' AND claimed_at=? AND review_hash=? AND checkpoint=? RETURNING *",JSON.stringify(result),row.id,row.owner,row.claimed_at,row.review_hash,row.checkpoint)
   :await first(db,"UPDATE agent_stage_jobs SET checkpoint=? WHERE id=? AND owner=? AND state='running' AND claimed_at=? AND review_hash=? AND checkpoint=? RETURNING *",JSON.stringify(next),row.id,row.owner,row.claimed_at,row.review_hash,row.checkpoint);
  if(!updated||result)return;
  row=updated;
 }
}
function responseJob(row,now){
 const state=['awaiting_review','approved'].includes(row.state)&&row.expires_at<=now?'expired':row.state;
 return {id:row.id,state,manifest:manifest(row),reviewHash:row.review_hash,
  ...(state==='awaiting_review'?{approvalCommand:'APPROVE '+row.review_hash}:{}),
  result:row.result?JSON.parse(row.result):null};
}
async function principal(ctx,aud,allow){
 // An HTTP header is never accepted as identity, even if it looks like an Access token.
 if(ctx?.access?.aud!==aud||typeof ctx.access.getIdentity!=='function')return null;
 const i=await ctx.access.getIdentity();
 if(!uuid.test(i?.user_uuid??'')||typeof i?.email!=='string'||!allow.includes(i.email.toLowerCase()))return null;
 return hash(['eternyx-stage-owner-v1',aud,i.user_uuid.toLowerCase()]);
}
async function readBody(request){
 if(request.headers.get('content-type')!=='application/json'||!request.body)throw Error('INVALID_BODY');
 const reader=request.body.getReader(),buf=new Uint8Array(1024);
 let size=0;
 try{
  while(true){const {done,value}=await reader.read();if(done)break;if(size+value.byteLength>buf.byteLength){await reader.cancel();throw Error('INVALID_BODY');}buf.set(value,size);size+=value.byteLength;}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,size)));
 }finally{reader.releaseLock();}
}
const browserHtml=`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Eternyx Agent · Private Staging</title><link rel="stylesheet" href="/stage.css"><script type="module" src="/stage.js"></script></head>
<body>
<a class="skip" href="#main">Skip to workspace</a>
<header class="app-bar"><div class="bar-inner">
<a class="brand" href="#main"><span aria-hidden="true">E</span> ETERNYX</a>
<nav aria-label="Workspace"><a href="#console">Console</a><a href="#missions">Missions</a><a href="#receipts">Receipts</a></nav>
<span class="environment">Private staging</span>
</div></header>
<main id="main" tabindex="-1">
<header class="hero"><p class="eyebrow">MISSION CONTROL</p><h1>What should we <span>accomplish?</span></h1><p>Prepare a bounded mission, review its exact inputs, and approve it. The hosted worker can finish after you close this tab.</p></header>
<div class="connection panel" aria-label="Staging status"><p id="stage-mode" class="badge">Checking access</p><p id="status" role="status">Checking staging.</p><p id="last-check"></p><p id="failure" role="alert" hidden></p><button id="refresh">Refresh</button></div>
<div class="workspace">
<section id="console" class="panel" tabindex="-1" aria-labelledby="console-title">
<p class="eyebrow">CONSOLE</p><h2 id="console-title">Give it an objective</h2><p>Start with the fixed two-calculation sample, or build a mission from supported calculations and text checks.</p>
<button class="primary" id="prepare" disabled>Prepare sample</button>
<details id="objective-form" open hidden><summary>Objective planner</summary><label for="objective-input">Synthetic English objective (supported commands only)</label><textarea id="objective-input" maxlength="600" rows="3" placeholder="Verify total 12, -5, 8 equals 15"></textarea><button id="objective-example" disabled>Load combined example</button><button class="primary" id="plan-objective" disabled>Preview plan</button><button id="use-objective-plan" disabled>Send plan to composer</button><pre id="objective-preview" aria-live="polite"></pre><p>Preview does not create a job or run tools. Review the generated JSON in the composer, prepare it, and type its exact approval. No model or external service is called.</p></details>
<details id="totals-form" hidden><summary>Reconcile your own numbers</summary><label for="input-values">Comma-separated whole numbers (up to 24)</label><input id="input-values" placeholder="120, -35, 40" maxlength="240" autocomplete="off"><label for="input-expected">Expected total</label><input id="input-expected" placeholder="125" maxlength="9" autocomplete="off"><button id="prepare-totals" disabled>Review totals mission</button><p>Private staging: use test numbers, not financial or personal data.</p></details><details id="text-form" hidden><summary>Analyze synthetic text</summary><label for="input-text">Test text (up to 240 ASCII characters)</label><textarea id="input-text" maxlength="240" rows="4" autocomplete="off"></textarea><label for="input-words">Expected word count</label><input id="input-words" maxlength="3" inputmode="numeric" autocomplete="off"><button id="prepare-text" disabled>Review text mission</button><p>Use synthetic text only. Do not enter confidential or personal information.</p></details><div id="combined-form" hidden><p>Fill in both the totals and text forms above to run a single combined mission.</p><button id="prepare-combined" disabled>Review combined mission</button></div>
<details id="composer-form" hidden><summary>Compose a custom mission</summary><label for="composer-json">Synthetic mission JSON (maximum 1024 bytes per request)</label><textarea id="composer-json" rows="9" maxlength="1024" spellcheck="false"></textarea><button id="load-composer" disabled>Load editable example</button><button id="prepare-composed" disabled>Review custom mission</button><button id="preflight-composed" disabled>Validate graph</button><button id="load-capabilities" disabled>Discover capabilities</button><pre id="capability-preview" aria-live="polite"></pre><p>Up to six ordered tasks. Use only built-in sum, text statistics, comparisons and summary tools. No personal data or executable code.</p></details>
<p><a class="section-link" href="#missions">Go to mission review</a></p>
</section>
<section id="missions" class="panel" tabindex="-1" aria-labelledby="missions-title">
<p class="eyebrow">MISSIONS</p><h2 id="missions-title">Review and approve</h2>
<label for="jobs">Your saved jobs</label><select id="jobs" disabled></select><p id="milestone"></p>
<details id="review-summary" hidden><summary>Mission steps and inputs</summary><ol id="mission-steps"></ol></details>
<details open><summary>Exact review and verified receipts</summary><pre id="record"></pre></details>
<button id="save-review" hidden>Save review reference</button>
<div class="approval">
<label for="command">Type the exact approval command</label><code id="approval-command"></code><button type="button" id="copy-approval" hidden>Copy command</button>
<p id="approval-time" hidden></p><p id="approval-help" hidden></p>
<input id="command" aria-describedby="approval-time approval-help" maxlength="72" autocomplete="off" spellcheck="false" disabled>
<button class="primary" id="approve" disabled>Approve for background</button><button id="cancel" disabled>Cancel pending or checkpointed job</button>
<fieldset id="confirm-cancel" hidden><legend>Cancel this job?</legend><button type="button" id="cancel-yes">Confirm cancellation</button><button type="button" id="cancel-no">Keep job</button></fieldset>
</div><p><a class="section-link" href="#receipts">Go to verified results</a></p></section>
<section id="receipts" class="panel" tabindex="-1" aria-labelledby="receipts-title">
<p class="eyebrow">RECEIPTS</p><h2 id="receipts-title">Verified results</h2>
<p>Receipts appear here after the selected mission completes. To reopen a result, select its job under Missions.</p>
<div id="receipt-summary" aria-label="Verified results"></div><button id="download-receipt" hidden>Download mission receipt</button>
</section>
</div>
<footer>Built-in calculations and text analysis only. No model, external tools, or production data.</footer>
</main></body></html>`;
const browserCss=`:root{color-scheme:dark;--bg:#0b0b12;--surface:#15141f;--field:#101019;--ink:#f4f3fc;--muted:#b7b5cc;--line:#39364c;--focus:#9cebf3;--gradient:linear-gradient(105deg,#b69aff,#56ddeb);background:var(--bg);color:var(--ink);font:1rem/1.55 system-ui,sans-serif}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:radial-gradient(ellipse at top left,#211833 0,transparent 34rem),radial-gradient(ellipse at top right,#10232d 0,transparent 30rem)}
a{color:inherit}
.section-link{color:#d6c8ff;text-underline-offset:.18em;display:inline-flex;align-items:center;min-height:44px}
:focus-visible{outline:3px solid var(--focus);outline-offset:3px}
.skip{position:fixed;left:1rem;top:.5rem;z-index:5;background:var(--surface);padding:.5rem 1rem;transform:translateY(-150%)}
.skip:focus{transform:none}
.app-bar{position:sticky;top:0;z-index:2;background:#0c0c14;border-bottom:1px solid var(--line)}
.bar-inner{display:flex;align-items:center;gap:1rem;min-height:4rem;max-width:73rem;margin:auto;padding:.2rem clamp(1rem,4vw,2rem)}
.brand{display:inline-flex;align-items:center;gap:.6rem;font-weight:800;letter-spacing:.16em;text-decoration:none;min-height:44px}
.brand span{display:grid;place-items:center;width:1.75rem;height:1.75rem;border-radius:.55rem;color:#141123;background:var(--gradient);letter-spacing:0}
nav{display:flex;gap:.25rem;margin-left:auto}
nav a{display:grid;place-items:center;padding:.5rem .85rem;min-height:44px;border-radius:.65rem;text-decoration:none;color:var(--muted)}
nav a:hover,nav a:focus-visible{background:#262438;color:var(--ink)}
.environment,.badge{border:1px solid var(--line);border-radius:2rem;padding:.2rem .65rem;color:var(--muted);width:fit-content;font-size:.8rem}
main{max-width:73rem;padding:clamp(1rem,4vw,2rem);margin:auto}
#main,#console,#missions,#receipts{scroll-margin-top:5rem}
.workspace{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:1rem;align-items:start}
#receipts{grid-column:1/-1}
.workspace section:target{border-color:#8f7cc7}
.hero{padding:clamp(1.5rem,5vw,3rem) 0 1.25rem}
.hero h1{font-size:clamp(2rem,5vw,3.7rem);line-height:1.06;letter-spacing:-.04em;margin:.15em 0}
.hero h1 span{color:#c9b7ff}
@supports ((background-clip:text) or (-webkit-background-clip:text)){.hero h1 span{background:var(--gradient);background-clip:text;-webkit-background-clip:text;color:transparent}}
.hero>p:not(.eyebrow){max-width:38rem}
h2{line-height:1.15;font-size:clamp(1.35rem,3vw,1.8rem);margin:.25rem 0 .75rem}
p{color:var(--muted);margin:.5rem 0 .8rem}
.eyebrow{font-size:.75rem;letter-spacing:.19em;color:#d6c8ff;font-weight:750;margin:0}
.panel{min-width:0;padding:clamp(1rem,2.75vw,1.65rem);border:1px solid var(--line);border-radius:1rem;background:var(--surface)}
.connection{margin-bottom:1rem;display:flex;align-items:center;flex-wrap:wrap;gap:.45rem 1rem}
.connection p{margin:0}
#last-check{font-size:.8rem}
#failure{flex-basis:100%;color:#ffd3d3}
#refresh{margin-left:auto}
label{display:block;font-weight:650;margin:.75rem 0 .3rem}
button,input,select,textarea{font:inherit;color:var(--ink);background:var(--field);border:1px solid var(--line);border-radius:.65rem;max-width:100%;min-height:44px;padding:.55rem .7rem}
button{margin:.25rem .3rem .25rem 0;font-weight:650;cursor:pointer}
button:not(:disabled):hover{border-color:var(--focus)}
button.primary:not(:disabled){background:var(--gradient);color:#141123;border-color:transparent}
button:disabled,input:disabled,select:disabled{opacity:.52;cursor:not-allowed}
input,textarea,select{width:100%}
textarea{display:block;resize:vertical;margin-bottom:.4rem}
code{overflow-wrap:anywhere}
#approval-command:not(:empty){display:block;padding:.75rem;background:var(--field);border:1px solid var(--line);border-radius:.6rem;margin-bottom:.4rem}
pre{padding:.75rem;overflow:auto;max-height:23rem;background:var(--field);border-radius:.6rem;white-space:pre-wrap;overflow-wrap:anywhere}
pre:empty{display:none}
details{margin:.85rem 0;border:1px solid var(--line);border-radius:.7rem;padding:.25rem .75rem}
summary{padding:.6rem 0;cursor:pointer;font-weight:650}
ol{padding-left:1.25rem}
.approval{border-top:1px solid var(--line);margin-top:1rem;padding-top:.25rem}
fieldset{min-width:0;border:1px solid var(--line);border-radius:.6rem}
footer{font-size:.85rem;color:var(--muted);padding:1rem 0}
@media(max-width:47rem){
 .bar-inner{justify-content:space-between}
 .workspace{grid-template-columns:minmax(0,1fr)}
 nav{margin:0;position:fixed;inset:auto 0 0;z-index:3;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));background:#0c0c14;border-top:1px solid var(--line);padding:.4rem .6rem calc(.4rem + env(safe-area-inset-bottom))}
 nav a{padding:.5rem .2rem}
 main{padding-bottom:calc(5rem + env(safe-area-inset-bottom))}
 button,input,select,textarea{font-size:1rem}
}
@media(forced-colors:active){.hero h1 span{background:none;color:CanvasText}.brand span{border:1px solid ButtonText}.panel{border-color:CanvasText}}
`;
const browserJs=`
const $=id=>document.getElementById(id), s=$('status'), list=$('jobs'), input=$('command');
let active=null, busy=false, enabled=false, evidence=false, timer, objectivePlan=null;
let connected=false, cancelTarget=null, pollDelay=5000, countdown, checkedAt=null, serverClock=null;
const labels={awaiting_review:'Awaiting your review',approved:'Approved and queued',running:'Worker is running',completed:'Verified and completed',cancelled:'Cancelled',expired:'Approval expired',interrupted:'Interrupted; not retried'};
const errors={ORIGIN_DENIED:'Reload Mission Control from its original address.',INVALID_BODY:'Check the input size and format.',INVALID_REQUEST:'Check the mission values and their limits.',EXACT_APPROVAL_REQUIRED:'The command did not match this review.',JOB_INACTIVE:'This job is no longer waiting for that action. Refresh its status.',STAGING_CAPACITY:'This private rehearsal reached its job limit.',STAGING_LOCKED:'The staging window is closed or execution is locked.',EXECUTION_LOCKED:'Execution is locked.',STAGING_UNAVAILABLE:'The worker could not verify the current job. Refresh before trying again.',ACCESS_REQUIRED:'Your session ended. Reload this page and sign in.',NOT_FOUND:'This job is not available to this account.'};
const needsRefresh=new Set(['ACCESS_REQUIRED','STAGING_LOCKED','EXECUTION_LOCKED','STAGING_UNAVAILABLE','JOB_INACTIVE','NOT_FOUND','ORIGIN_DENIED','NETWORK','RESPONSE']);
function failure(code){const e=Error(errors[code]??'Could not refresh Mission Control. Check your connection and try Refresh.');e.code=code;return e;}
function now(){return serverClock?serverClock.wall+performance.now()-serverClock.mono:Date.now();}
function remaining(){return Number.isSafeInteger(active?.manifest?.expiresAt)?Math.max(0,active.manifest.expiresAt-now()):0;}
function dismissCancel(){cancelTarget=null;$('confirm-cancel').hidden=true;}
function updateExpiry(){
 const left=remaining(),t=$('approval-time'),review=active?.state==='awaiting_review'&&enabled;
 t.hidden=!review;if(!review)return;
 const secs=Math.ceil(left/1000);
 t.textContent=left?'Approval expires in '+Math.floor(secs/60)+':'+String(secs%60).padStart(2,'0'):'Approval expired. Refresh, then prepare a fresh review.';
}
function armCountdown(){
 clearTimeout(countdown);
 if(active?.state==='awaiting_review'&&enabled&&remaining()>0&&!document.hidden)countdown=setTimeout(()=>{controls();armCountdown();},1000);
}
function clearUnverified(){
 connected=false;enabled=false;evidence=false;checkedAt=null;cancelTarget=null;list.replaceChildren();input.value='';objectivePlan=null;$('objective-preview').textContent='';
 draw(null);$('stage-mode').textContent='Status unverified';s.textContent='Refresh is required before actions can resume.';
}
async function api(action,data){
 let r,body;
 try{r=await fetch('/api/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Staging':'1'},body:JSON.stringify(data)});}
 catch{throw failure('NETWORK');}
 if(r.redirected||r.status===401)throw failure('ACCESS_REQUIRED');
 try{body=await r.json();}catch{throw failure('RESPONSE');}
 if(!r.ok)throw failure(typeof body?.error==='string'&&Object.hasOwn(errors,body.error)?body.error:'RESPONSE');
 const providerTime=Date.parse(r.headers.get('date')??'');
 if(Number.isFinite(providerTime))serverClock={wall:providerTime,mono:performance.now()};
 return body;
}
function controls(){
 const review=active?.state==='awaiting_review', current=connected&&enabled;
 $('objective-form').hidden=!enabled;$('objective-input').disabled=!enabled||busy;$('objective-example').disabled=!enabled||busy;$('plan-objective').disabled=!enabled||busy;$('use-objective-plan').disabled=!enabled||busy||!objectivePlan;
 $('preflight-composed').disabled=!current||busy;$('load-capabilities').disabled=!current||busy;if(!current)$('capability-preview').textContent='';
 $('composer-form').hidden=!enabled;$('load-composer').disabled=!enabled||busy;$('prepare-composed').disabled=!enabled||busy;$('combined-form').hidden=!enabled;$('prepare-combined').disabled=!enabled||busy;$('text-form').hidden=!enabled;$('prepare-text').disabled=!enabled||busy;$('totals-form').hidden=!enabled;$('prepare-totals').disabled=!enabled||busy;$('prepare').disabled=!enabled||busy;$('refresh').disabled=busy;list.disabled=busy||!list.options.length;
 updateExpiry();
 input.disabled=busy||!review||!current||remaining()===0;$('approve').disabled=input.disabled||input.value!==active?.approvalCommand;
 $('copy-approval').hidden=!review||!current;$('copy-approval').disabled=input.disabled;
 $('approval-help').hidden=!review;
 const checkpointed=active?.state==='running'&&active?.progress?.cancellable===true&&active.progress.deadline>now();
 const pending=['awaiting_review','approved'].includes(active?.state)&&remaining()>0;
 $('cancel').disabled=busy||!current||!(pending||checkpointed);
 $('cancel-yes').disabled=$('cancel').disabled||cancelTarget!==active?.id;
 if($('cancel-yes').disabled)$('confirm-cancel').hidden=true;
}
function draw(job){
 if(active?.id!==job?.id||active?.state!==job?.state){input.value='';dismissCancel();$('approval-help').textContent='Copy or type the exact command, then approve this job explicitly.';}
 $('stage-mode').textContent=evidence?'Read-only receipts':enabled?'Execution window open':'Sign-in only';
 $('milestone').textContent=job?(Object.hasOwn(labels,job.state)?labels[job.state]:'Unknown job state'):'No mission selected';
 $('last-check').textContent=checkedAt===null?'No verified refresh yet.':'Last verified update: '+new Date(checkedAt).toLocaleTimeString();
 active=job;
 $('save-review').hidden=job?.state!=='awaiting_review';
 $('download-receipt').hidden=job?.state!=='completed'||!['sample','totals','text','combined','composed'].some(kind=>job?.manifest?.schema==='eternyx-stage-'+kind+'-v1');
 if(job)list.value=job.id;
 $('record').textContent=job?JSON.stringify(job,null,2):'No job selected.';
 $('approval-command').textContent=job?.approvalCommand??'';
 const steps=$('mission-steps');steps.replaceChildren();
 $('review-summary').hidden=!job?.manifest?.graph?.tasks?.length;
 for(const task of job?.manifest?.graph?.tasks??[]){
  const step=document.createElement('li');
  step.textContent=task.id+' · '+task.tool+(task.dependsOn.length?' · after '+task.dependsOn.join(', '):' · starts independently');
  const values=document.createElement('pre');
  values.textContent=JSON.stringify(task.input,null,2);step.append(values);steps.append(step);
 }
 $('receipt-summary').replaceChildren();
 for(const task of job?.result?.tasks??[]){
  const receipt=document.createElement('p');
  const v=task.receipt.output;
  receipt.textContent=task.id+': '+(task.receipt.tool==='mission.summarize-checks'?'Combined checks: '+(v.allMatch?'all match':'one or more mismatches')+' (verified)':task.receipt.tool==='text.stats'?'Characters '+v.characters+'; words '+v.words+'; lines '+v.lines+' (verified)':task.receipt.tool==='math.compare-total'||task.receipt.tool==='text.compare-words'
   ?'Expected '+v.expected+'; actual '+v.actual+'; difference '+v.difference+' ('+(v.matches?'match':'mismatch')+', verified)'
   :v.sum+' (verified)');
  $('receipt-summary').append(receipt);
 }
 s.textContent=evidence?(job?'Execution is disabled. Showing your verified receipt.':'Execution is disabled. No completed receipts for this account.'):
  !enabled?'Staging is in sign-in verification mode. Execution is disabled.':
  !job?'Ready to prepare a mission.':job.state==='approved'?'Approved. Waiting for the hosted worker.'+(job.forecast&&!job.forecast.fitsWindow?' Insufficient estimated time in the current window.':''):
  job.state==='completed'?'Completed. Inspect the verified receipts below.':job.progress?'Running: '+job.progress.completed+' / '+job.progress.total+' tasks checkpointed.'+(job.progress.mode==='adaptive'?' Adaptive: '+job.progress.decision.reason+'; next: '+job.progress.nextWave.join(', ')+'. Estimated ticks left: '+job.progress.decision.estimatedTicks+'.':job.progress.mode==='concurrent'?' Concurrent width '+job.progress.concurrencyLimit+'; next: '+job.progress.nextWave.join(', ')+'.':''):job.state.replaceAll('_',' ');
}
async function refresh(id=active?.id){
 const data=await api('list',{}),target=data.jobs.find(x=>x.id===id)??data.jobs[0];
 const job=target?await api('inspect',{id:target.id}):null;
 enabled=data.executionEnabled===true;evidence=data.receiptsReadOnly===true;connected=true;checkedAt=Date.now();list.replaceChildren();
 for(const j of data.jobs){const option=document.createElement('option');option.value=j.id;option.textContent=j.id;list.append(option);}
 draw(job);
}
async function act(f){
 if(busy)return;busy=true;clearTimeout(timer);$('failure').hidden=true;controls();
 try{await f();}catch(e){
  if(needsRefresh.has(e.code))clearUnverified();
  $('failure').textContent=e.code?e.message:e.message.startsWith('Enter ')||e.message.startsWith('Complete ')?e.message:'Could not refresh Mission Control. Try Refresh.';
  $('failure').hidden=false;pollDelay=5000;return;
 }finally{busy=false;controls();armCountdown();}
 if(['approved','running'].includes(active?.state)&&!document.hidden){
  timer=setTimeout(()=>act(()=>refresh()),pollDelay);pollDelay=Math.min(15000,pollDelay+5000);
 }else pollDelay=5000;
}
$('prepare').onclick=()=>act(async()=>refresh((await api('prepare',{})).id));
$('prepare-totals').onclick=()=>act(async()=>{
 const integers=$('input-values').value.split(',').map(x=>x.trim());
 const target=$('input-expected').value.trim();
 const whole=s=>/^-?[0-9]+$/.test(s);
 if(!integers.every(whole)||!whole(target))throw Error('Enter comma-separated whole numbers and an expected whole number.');
 await refresh((await api('prepare',{values:integers.map(Number),expected:Number(target)})).id);
});
$('prepare-text').onclick=()=>act(async()=>{
 const text=$('input-text').value,expected=$('input-words').value.trim();
 if(!/^[0-9]+$/.test(expected))throw Error('Enter an expected whole word count.');
 await refresh((await api('prepare',{text,expectedWords:Number(expected)})).id);
});
$('prepare-combined').onclick=()=>act(async()=>{
 const values=$('input-values').value.split(',').map(x=>x.trim()),expected=$('input-expected').value.trim();
 const text=$('input-text').value,expectedWords=$('input-words').value.trim();
 const whole=s=>/^-?[0-9]+$/.test(s);
 if(!values.every(whole)||!whole(expected)||!whole(expectedWords))throw Error('Complete both forms with whole numbers.');
 await refresh((await api('prepare',{values:values.map(Number),expected:Number(expected),text,expectedWords:Number(expectedWords)})).id);
});
$('composer-json').oninput=()=>{$('capability-preview').textContent='';};
$('load-composer').onclick=()=>{$('capability-preview').textContent='';$('composer-json').value=JSON.stringify({objective:'Check two synthetic totals',tasks:[
 {id:'first',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},
 {id:'second',tool:'math.sum',input:{values:[4,5]},dependsOn:[]},
 {id:'verify-first',tool:'math.compare-total',input:{expected:5},dependsOn:['first']},
 {id:'verify-second',tool:'math.compare-total',input:{expected:9},dependsOn:['second']},
 {id:'report',tool:'mission.summarize-checks',input:{},dependsOn:['verify-first','verify-second']}
]},null,2);};
$('load-capabilities').onclick=()=>act(async()=>{
 $('capability-preview').textContent=JSON.stringify(await api('capabilities',{}),null,2);
});
$('preflight-composed').onclick=()=>act(async()=>{
 $('capability-preview').textContent='';
 let graph;try{graph=JSON.parse($('composer-json').value);}catch{throw Error('Enter valid mission JSON.');}
 const compact=JSON.stringify(graph);
 if(compact.length>1024)throw Error('Enter a smaller mission graph.');
 $('capability-preview').textContent=JSON.stringify(await api('preflight',{graph}),null,2);
});
$('prepare-composed').onclick=()=>act(async()=>{
 let mission;try{mission=JSON.parse($('composer-json').value);}catch{throw Error('Enter valid mission JSON.');}
 await refresh((await api('prepare',mission)).id);
});
function downloadJson(name,value){
 const url=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)],{type:'application/json'}));
 const link=document.createElement('a');link.href=url;link.download=name;
 document.body.append(link);try{link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
}
$('save-review').onclick=()=>{
 if(busy||active?.state!=='awaiting_review')return;
 downloadJson('eternyx-review-'+active.id+'.json',{schema:'eternyx-review-reference-v1',jobId:active.id,reviewHash:active.reviewHash,ownerBinding:active.manifest.ownerBinding});
};
$('download-receipt').onclick=()=>{
 if(busy||!active||$('download-receipt').hidden)return;
 downloadJson('eternyx-receipt-'+active.id+'.json',active);
};
function clearObjectivePlan(){objectivePlan=null;$('objective-preview').textContent='';controls();}
$('objective-input').oninput=clearObjectivePlan;
$('objective-example').onclick=()=>{$('objective-input').value='Verify total 1, 2 equals 3; verify word count of "alpha beta" equals 2';clearObjectivePlan();};
$('plan-objective').onclick=()=>act(async()=>{
 clearObjectivePlan();
 const result=await api('plan',{objective:$('objective-input').value});
 $('objective-preview').textContent=JSON.stringify(result,null,2);
 if(result.supported)objectivePlan=result.graph;
});
$('use-objective-plan').onclick=()=>{
 if(!enabled||busy||!objectivePlan)return;
 $('capability-preview').textContent='';$('composer-json').value=JSON.stringify(objectivePlan);
 $('composer-form').open=true;$('composer-json').focus();
};
$('refresh').onclick=()=>{pollDelay=5000;return act(()=>refresh());};list.onchange=()=>{dismissCancel();return act(()=>refresh(list.value));};input.oninput=controls;
$('approve').onclick=()=>{if(!$('approve').disabled){const {id,reviewHash}=active,confirmation=input.value;input.value='';return act(async()=>draw(await api('approve',{id,reviewHash,confirmation})));}};
$('copy-approval').onclick=async()=>{
 if($('copy-approval').disabled)return;
 const selected=active.id,command=active.approvalCommand;
 try{await navigator.clipboard.writeText(command);if(active?.id===selected)$('approval-help').textContent='Command copied. Paste it into the field, then approve explicitly.';}
 catch{if(active?.id===selected)$('approval-help').textContent='Could not copy. Select and copy the command manually.';}
};
$('cancel').onclick=()=>{
 if($('cancel').disabled)return;
 cancelTarget=active.id;$('confirm-cancel').hidden=false;controls();$('cancel-no').focus();
};
$('cancel-no').onclick=()=>{dismissCancel();$('cancel').focus();};
$('cancel-yes').onclick=()=>{
 if($('cancel-yes').disabled||cancelTarget!==active?.id)return;
 const id=cancelTarget;dismissCancel();return act(async()=>draw(await api('cancel',{id})));
};
document.addEventListener('visibilitychange',()=>{if(!document.hidden){pollDelay=5000;return act(()=>refresh());}else{clearTimeout(timer);clearTimeout(countdown);}});
act(()=>refresh());
`;
const assets=new Map([['/',[browserHtml,'text/html']],['/stage.css',[browserCss,'text/css']],['/stage.js',[browserJs,'text/javascript']]]);
const routes={capabilities:[],preflight:['graph'],plan:['objective'],prepare:[],list:[],inspect:['id'],approve:['id','reviewHash','confirmation'],cancel:['id']};
// Both legacy paths must still be inside their current execution window
// and hold the same reviewed claim immediately before publishing a receipt.
async function publishLegacyResult(db,env,row,clock,result){
 const now=clock();
 if(!settings(env,now)?.active||workforceMode(env)!=='legacy'||now>=row.claimed_at+windowMs)return;
 await run(db,"UPDATE agent_stage_jobs SET state='completed',result=? WHERE id=? AND owner=? AND review_hash=? AND state='running' AND claimed_at=?",JSON.stringify(result),row.id,row.owner,row.review_hash,row.claimed_at);
}
// The fixed sample can finish in the short platform waitUntil window. D1
// claim fencing keeps this path mutually exclusive with the ordinary cron.
function dispatchApprovedSample(ctx,env,db,approved,clock){
 if(env.STAGING_SAMPLE_DISPATCH!=='1'||jobKind(approved)!=='sample'||workforceMode(env)!=='legacy'||typeof ctx?.waitUntil!=='function')return;
 let registered=false;
 const work=Promise.resolve().then(async()=>{
  if(!registered)return;
  const now=clock();
  if(!settings(env,now)?.active||approved.expires_at<=now)return;
  const claimed=await first(db,"UPDATE agent_stage_jobs SET state='running',claimed_at=? WHERE id=? AND owner=? AND review_hash=? AND state='approved' AND expires_at>? RETURNING *",now,approved.id,approved.owner,approved.review_hash,now);
  if(!claimed)return;
  if(jobKind(claimed)!=='sample'||await hash(manifest(claimed))!==approved.review_hash)throw Error('REVIEW_INTEGRITY');
  const result=await results(claimed);
  await publishLegacyResult(db,env,claimed,clock,result);
 }).catch(()=>{
  // Do not expose inputs or identities. A failed claim never bypasses fencing;
  // unclaimed rows remain queued, while the normal stale-claim policy applies
  // to rows interrupted after a successful claim.
  console.warn('ETERNYX_STAGING_SAMPLE_DISPATCH_FAILED');
 });
 try{ctx.waitUntil(work);registered=true;}catch{/* A rejected registration leaves the job for cron. */}
}
export function createStagingWorker({clock=Date.now}={}){
 return {
  async fetch(request,env,ctx){
   const now=clock(), conf=settings(env,now);
   if(!conf)return deny(503,'STAGING_LOCKED');
   const url=new URL(request.url);
   if(url.origin!==conf.url||url.search||url.username||url.password)return deny(404,'NOT_FOUND');
   try{
    const owner=await principal(ctx,env.ACCESS_AUD,conf.allow);
    if(!owner)return deny(403,'ACCESS_REQUIRED');
    if(request.method==='GET'&&assets.has(url.pathname)){const [v,type]=assets.get(url.pathname);return reply(200,v,type+'; charset=utf-8');}
    const action=url.pathname.match(/^\/api\/([a-z]+)$/)?.[1];
    if(request.method!=='POST'||!Object.hasOwn(routes,action))return deny(404,'NOT_FOUND');
    if(request.headers.get('origin')!==conf.url||request.headers.get('x-eternyx-staging')!=='1')return deny(403,'ORIGIN_DENIED');
    let body;try{body=await readBody(request);}catch{return deny(400,'INVALID_BODY');}
    const custom=action==='prepare'&&validTotals(body),textMission=action==='prepare'&&validText(body),combined=action==='prepare'&&validCombined(body),composed=action==='prepare'&&validComposed(body);
    if((!custom&&!textMission&&!combined&&!composed&&!exact(body,routes[action]))||(Object.hasOwn(body,'id')&&(typeof body.id!=='string'||!uuid.test(body.id))))return deny(400,'INVALID_REQUEST');
    if(!conf.active&&!conf.evidence)return action==='list'?reply(200,{executionEnabled:false,jobs:[]}):deny(503,'EXECUTION_LOCKED');
    const db=env.STAGE_DB;
    if(conf.evidence){
     if(action==='list')return reply(200,{executionEnabled:false,receiptsReadOnly:true,
      jobs:await all(db,"SELECT id FROM agent_stage_jobs WHERE owner=? AND state='completed' ORDER BY created_at DESC,id LIMIT 8",owner)});
     if(action!=='inspect')return deny(503,'EXECUTION_LOCKED');
     const completed=await first(db,"SELECT * FROM agent_stage_jobs WHERE id=? AND owner=? AND state='completed'",body.id,owner);
     if(!completed)return deny(404,'NOT_FOUND');
     if(JSON.stringify(await results(completed))!==completed.result)throw Error('RESULT_INTEGRITY');
     return reply(200,responseJob(completed,now));
    }
    if(action==='capabilities')return reply(200,capabilityCatalog());
    if(action==='preflight')return reply(200,preflightCapabilityGraph(body.graph));
    if(action==='plan')return reply(200,planObjective(body));
    if(action==='list')return reply(200,{executionEnabled:true,jobs:await all(db,'SELECT id FROM agent_stage_jobs WHERE owner=? ORDER BY created_at DESC,id LIMIT 8',owner)});
    if(action==='prepare'){
     const row={id:crypto.randomUUID(),owner,created_at:now,expires_at:now+windowMs,state:'awaiting_review',result:null};
     if(custom)row.totals_input=JSON.stringify({values:body.values,expected:body.expected});
     if(textMission)row.text_input=JSON.stringify({text:body.text,expectedWords:body.expectedWords});
     if(combined)row.combined_input=JSON.stringify({values:body.values,expected:body.expected,text:body.text,expectedWords:body.expectedWords});
     if(composed)row.composed_input=JSON.stringify(body);
     row.review_hash=await hash(manifest(row));
     const insert=composed?await run(db,"INSERT INTO agent_stage_jobs(id,owner,created_at,expires_at,review_hash,state,composed_input) SELECT ?,?,?,?,?,'awaiting_review',? WHERE (SELECT count(*) FROM agent_stage_jobs WHERE owner=?)<8 AND (SELECT count(*) FROM agent_stage_jobs)<40",row.id,owner,now,row.expires_at,row.review_hash,row.composed_input,owner):combined?await run(db,"INSERT INTO agent_stage_jobs(id,owner,created_at,expires_at,review_hash,state,combined_input) SELECT ?,?,?,?,?,'awaiting_review',? WHERE (SELECT count(*) FROM agent_stage_jobs WHERE owner=?)<8 AND (SELECT count(*) FROM agent_stage_jobs)<40",row.id,owner,now,row.expires_at,row.review_hash,row.combined_input,owner):textMission?await run(db,"INSERT INTO agent_stage_jobs(id,owner,created_at,expires_at,review_hash,state,text_input) SELECT ?,?,?,?,?,'awaiting_review',? WHERE (SELECT count(*) FROM agent_stage_jobs WHERE owner=?)<8 AND (SELECT count(*) FROM agent_stage_jobs)<40",row.id,owner,now,row.expires_at,row.review_hash,row.text_input,owner):custom?await run(db,"INSERT INTO agent_stage_jobs(id,owner,created_at,expires_at,review_hash,state,totals_input) SELECT ?,?,?,?,?,'awaiting_review',? WHERE (SELECT count(*) FROM agent_stage_jobs WHERE owner=?)<8 AND (SELECT count(*) FROM agent_stage_jobs)<40",row.id,owner,now,row.expires_at,row.review_hash,row.totals_input,owner):await run(db,"INSERT INTO agent_stage_jobs(id,owner,created_at,expires_at,review_hash,state) SELECT ?,?,?,?,?,'awaiting_review' WHERE (SELECT count(*) FROM agent_stage_jobs WHERE owner=?)<8 AND (SELECT count(*) FROM agent_stage_jobs)<40",row.id,owner,now,row.expires_at,row.review_hash,owner);
     return insert.meta.changes===1?reply(201,responseJob(row,now)):deny(409,'STAGING_CAPACITY');
    }
    const row=await first(db,'SELECT * FROM agent_stage_jobs WHERE id=? AND owner=?',body.id,owner);
    if(!row)return deny(404,'NOT_FOUND');
    if(await hash(manifest(row))!==row.review_hash)throw Error('REVIEW_INTEGRITY');
    if(action==='inspect'){
     if(row.state==='completed'&&JSON.stringify(await results(row))!==row.result)throw Error('RESULT_INTEGRITY');
     const view=responseJob(row,now);
     if(row.state==='running'&&row.checkpoint!=null){view.progress=await checkpointProgress(row,env,now);view.progress.cancellable=checkpointModes.includes(workforceMode(env));}
     if(view.state==='approved'&&workforceMode(env)==='adaptive')view.forecast=adaptiveDecision(view.manifest.graph,[],2,now,effectiveDeadline(row,env,now));
     return reply(200,view);
    }
    if(action==='approve'){
     if(body.reviewHash!==row.review_hash||body.confirmation!=='APPROVE '+row.review_hash)return deny(403,'EXACT_APPROVAL_REQUIRED');
     const updated=await first(db,"UPDATE agent_stage_jobs SET state='approved' WHERE id=? AND owner=? AND review_hash=? AND state='awaiting_review' AND expires_at>? RETURNING *",row.id,owner,row.review_hash,clock());
     if(!updated)return deny(409,'JOB_INACTIVE');
     dispatchApprovedSample(ctx,env,db,updated,clock);
     return reply(200,responseJob(updated,now));
    }
    if(row.state==='running'&&row.checkpoint!=null&&checkpointModes.includes(workforceMode(env))){
     const stopped=await first(db,"UPDATE agent_stage_jobs SET state='cancelled',claimed_at=NULL,checkpoint=NULL WHERE id=? AND owner=? AND state='running' AND claimed_at=? AND review_hash=? AND checkpoint=? AND claimed_at>? RETURNING *",row.id,owner,row.claimed_at,row.review_hash,row.checkpoint,clock()-windowMs);
     return stopped?reply(200,responseJob(stopped,now)):deny(409,'JOB_INACTIVE');
    }
    const cancelled=await first(db,"UPDATE agent_stage_jobs SET state='cancelled' WHERE id=? AND owner=? AND state IN ('awaiting_review','approved') AND expires_at>? RETURNING *",row.id,owner,clock());
    return cancelled?reply(200,responseJob(cancelled,now)):deny(409,'JOB_INACTIVE');
   }catch{return deny(503,'STAGING_UNAVAILABLE');}
  },
  async scheduled(controller,env){
   const now=clock(),conf=settings(env,now);
   if(!conf?.active||controller?.cron!=='* * * * *')return;
   const db=env.STAGE_DB;
   const mode=workforceMode(env);
   if(checkpointModes.includes(mode))return checkpointTick(db,env,clock,now,mode);
   if(mode==='locked')return;
   await run(db,"UPDATE agent_stage_jobs SET state='expired' WHERE state IN ('awaiting_review','approved') AND expires_at<=?",now);
   await run(db,"UPDATE agent_stage_jobs SET state='interrupted' WHERE state='running' AND claimed_at<=?",now-windowMs);
   const row=await first(db,"UPDATE agent_stage_jobs SET state='running',claimed_at=?1 WHERE id=(SELECT id FROM agent_stage_jobs WHERE state='approved' AND expires_at>?1 ORDER BY created_at,id LIMIT 1) AND state='approved' AND expires_at>?1 RETURNING *",now);
   if(!row)return;
   const result=await results(row);
   await publishLegacyResult(db,env,row,clock,result);
  }
 };
}
export default createStagingWorker();
