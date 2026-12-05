import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

const sha=value=>createHash('sha256').update(JSON.stringify(value),'utf8').digest('hex');
const hex=/^[a-f0-9]{64}$/;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const integer=(v,max)=>Number.isSafeInteger(v)&&Math.abs(v)<=max;
const require=(condition)=>{if(!condition)throw new Error('INVALID_HOSTED_RECEIPT');};
const task=(id,tool,input,dependsOn=[])=>({id,tool,input,dependsOn});

function expectedGraph(m,kind){
 const g=m.graph;
 require(exact(g,['objective','tasks'])&&Array.isArray(g.tasks)&&g.tasks.length===2);
 if(kind==='sample')return {objective:'Verify two sample calculations in dependency order',tasks:[
  task('total','math.sum',{values:[12,25,8]}),task('check','math.sum',{values:[40,5]},['total'])]};
 const [a,b]=g.tasks;
 require(exact(a,['id','tool','input','dependsOn'])&&exact(b,['id','tool','input','dependsOn']));
 if(kind==='totals'){
  require(exact(a.input,['values'])&&Array.isArray(a.input.values)&&a.input.values.length>=1&&a.input.values.length<=24&&a.input.values.every(v=>integer(v,1_000_000)));
  require(exact(b.input,['expected'])&&integer(b.input.expected,24_000_000));
  return {objective:'Reconcile a list of numbers against an expected total',tasks:[
   task('total','math.sum',{values:a.input.values}),task('reconcile','math.compare-total',{expected:b.input.expected},['total'])]};
 }
 require(exact(a.input,['text'])&&typeof a.input.text==='string'&&a.input.text.length>=1&&a.input.text.length<=240&&/^[\x20-\x7e\t\n\r]+$/.test(a.input.text)&&a.input.text.trim().length>0);
 require(exact(b.input,['expectedWords'])&&integer(b.input.expectedWords,240)&&b.input.expectedWords>=0);
 return {objective:'Analyze synthetic text and verify its expected word count',tasks:[
  task('stats','text.stats',{text:a.input.text}),task('check-words','text.compare-words',{expectedWords:b.input.expectedWords},['stats'])]};
}

function outputs(graph,kind){
 const [a,b]=graph.tasks;
 if(kind==='sample')return [{sum:45},{sum:45}];
 if(kind==='totals'){
  // Use BigInt accumulation instead of the Worker's Number reduction.
  const actual=Number(a.input.values.reduce((total,v)=>total+BigInt(v),0n));
  const expected=b.input.expected;
  return [{sum:actual},{actual,expected,difference:actual-expected,matches:actual===expected}];
 }
 const text=a.input.text;
 // Count transitions into words and line breaks without splitting on regex.
 let words=0,lines=1,inWord=false;
 for(let i=0;i<text.length;i++){
  const c=text[i],space=c===' '||c==='\t'||c==='\r'||c==='\n';
  if(!space&&!inWord)words++;
  inWord=!space;
  if(c==='\r'||(c==='\n'&&text[i-1]!=='\r'))lines++;
 }
 const expected=b.input.expectedWords;
 return [{characters:text.length,words,lines},{actual:words,expected,difference:words-expected,matches:words===expected}];
}

// Checks internal consistency only. No signature, provider identity, execution
// timestamp, live authorization or historical execution can be inferred.
export function verifyHostedReceipt(job){
 require(exact(job,['id','state','manifest','reviewHash','result'])&&job.state==='completed'&&typeof job.id==='string'&&uuid.test(job.id)&&typeof job.reviewHash==='string'&&hex.test(job.reviewHash));
 const m=job.manifest;
 require(exact(m,['schema','id','ownerBinding','expiresAt','graph'])&&m.id===job.id&&typeof m.ownerBinding==='string'&&hex.test(m.ownerBinding)&&Number.isSafeInteger(m.expiresAt)&&m.expiresAt>0);
 const kind=typeof m.schema==='string'?/^eternyx-stage-(sample|totals|text)-v1$/.exec(m.schema)?.[1]:null;
 require(kind);
 const graph=expectedGraph(m,kind);
 require(isDeepStrictEqual(m.graph,graph));
 const canonical={schema:m.schema,id:m.id,ownerBinding:m.ownerBinding,expiresAt:m.expiresAt,graph};
 require(sha(canonical)===job.reviewHash);
 const values=outputs(graph,kind);
 const tasks=graph.tasks.map((t,i)=>{
  const output=values[i];
  const input=i===1&&kind!=='sample'?{...t.input,dependency:sha(values[0])}:t.input;
  return {id:t.id,state:'verified',receipt:{tool:t.tool,inputHash:sha(input),output,outputHash:sha(output)}};
 });
 const core={schema:'eternyx-stage-'+kind+'-result-v1',jobId:job.id,reviewHash:job.reviewHash,tasks,externalActions:false};
 const expected={...core,resultHash:sha(core)};
 require(isDeepStrictEqual(job.result,expected));
 return {consistent:true,missionType:kind,taskCount:tasks.length,resultHash:expected.resultHash,
  assurance:'internal-consistency-only',authenticityVerified:false,executionProven:false};
}
