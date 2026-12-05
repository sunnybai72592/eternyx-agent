import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const check=x=>{if(!x)throw Error('INVALID_STAGING_RECEIPT');};
const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const integer=(x,n)=>Number.isSafeInteger(x)&&Math.abs(x)<=n;
const valuesOk=x=>Array.isArray(x)&&x.length>=1&&x.length<=24&&x.every(v=>integer(v,1000000));
const textOk=x=>typeof x==='string'&&x.length>=1&&x.length<=240&&/^[\x20-\x7e\t\r\n]+$/.test(x)&&x.trim().length>0;
const wordCountOk=x=>integer(x,240)&&x>=0;
const digest=/^[a-f0-9]{64}$/;
const id=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const maxReceiptBytes=32768;
const task=(id,tool,input,dependsOn=[])=>({id,tool,input,dependsOn});
const sumTask=values=>task('total','math.sum',{values});
const statsTask=text=>task('stats','text.stats',{text});
const totalCheck=expected=>task('reconcile','math.compare-total',{expected},['total']);
const wordCheck=expectedWords=>task('check-words','text.compare-words',{expectedWords},['stats']);
function validateGraph(kind,g){
 check(exact(g,['objective','tasks'])&&Array.isArray(g.tasks)&&g.tasks.length>=1&&g.tasks.length<=6);
 const t=g.tasks;
 let expected;
 switch(kind){
 case 'sample':expected={objective:'Verify two sample calculations in dependency order',tasks:[sumTask([12,25,8]),task('check','math.sum',{values:[40,5]},['total'])]};break;
 case 'totals':expected={objective:'Reconcile a list of numbers against an expected total',tasks:[sumTask(t[0]?.input?.values),totalCheck(t[1]?.input?.expected)]};break;
 case 'text':expected={objective:'Analyze synthetic text and verify its expected word count',tasks:[statsTask(t[0]?.input?.text),wordCheck(t[1]?.input?.expectedWords)]};break;
 case 'combined':expected={objective:'Verify numeric totals and text metrics together',tasks:[sumTask(t[0]?.input?.values),statsTask(t[1]?.input?.text),totalCheck(t[2]?.input?.expected),wordCheck(t[3]?.input?.expectedWords),task('summary','mission.summarize-checks',{},['reconcile','check-words'])]};break;
 case 'composed':check(typeof g.objective==='string'&&g.objective.length>=1&&g.objective.length<=100&&/^[\x20-\x7e]+$/.test(g.objective)&&g.objective.trim());break;
 default:throw Error('INVALID_SCHEMA');
 }
 if(expected)check(equal(g,expected));
 const seen=new Map();
 for(const s of t){
  check(exact(s,['id','tool','input','dependsOn'])&&typeof s.id==='string'&&/^[a-z][a-z0-9-]{0,19}$/.test(s.id)&&!seen.has(s.id)&&Array.isArray(s.dependsOn)&&s.dependsOn.length<=4&&new Set(s.dependsOn).size===s.dependsOn.length&&s.dependsOn.every(k=>typeof k==='string'&&seen.has(k)));
  const deps=s.dependsOn.map(k=>seen.get(k));
  const x=s.input;
  switch(s.tool){
   case 'math.sum':check((deps.length===0||(kind==='sample'&&s.id==='check'))&&exact(x,['values'])&&valuesOk(x.values));break;
   case 'text.stats':check(deps.length===0&&exact(x,['text'])&&textOk(x.text));break;
   case 'math.compare-total':check(deps.length===1&&deps[0]==='math.sum'&&exact(x,['expected'])&&integer(x.expected,24000000));break;
   case 'text.compare-words':check(deps.length===1&&deps[0]==='text.stats'&&exact(x,['expectedWords'])&&wordCountOk(x.expectedWords));break;
   case 'mission.summarize-checks':check(deps.length>=1&&deps.every(v=>v==='math.compare-total'||v==='text.compare-words')&&exact(x,[]));break;
   default:throw Error('INVALID_TOOL');
  }
  seen.set(s.id,s.tool);
 }
}
function recompute(g){
 const receipts=new Map(),tasks=[];
 for(const s of g.tasks){
  const deps=s.dependsOn.map(k=>receipts.get(k));
  let input=s.input,output;
  switch(s.tool){
   case 'math.sum':output={sum:Number(input.values.reduce((a,b)=>a+BigInt(b),0n))};break;
   case 'text.stats':{
    const text=input.text;
    let words=0,inWord=false,lines=1;
    for(let i=0;i<text.length;i++){
     const c=text[i],space=c===' '||c==='\t'||c==='\r'||c==='\n';
     if(!space&&!inWord)words++;
     inWord=!space;
     if(c==='\r'||(c==='\n'&&text[i-1]!=='\r'))lines++;
    }
    output={characters:text.length,words,lines};break;
   }
   case 'math.compare-total':
   case 'text.compare-words':{
    const numeric=s.tool==='math.compare-total',prev=deps[0].receipt;
    const actual=numeric?prev.output.sum:prev.output.words,expected=numeric?input.expected:input.expectedWords;
    input=numeric?{expected,dependency:prev.outputHash}:{expectedWords:expected,dependency:prev.outputHash};
    output={actual,expected,difference:actual-expected,matches:actual===expected};break;
   }
   case 'mission.summarize-checks':{
    input={dependencies:deps.map(r=>({id:r.id,outputHash:r.receipt.outputHash}))};
    const checks=deps.map(r=>({id:r.id,matches:r.receipt.output.matches}));
    output={checks,allMatch:checks.every(r=>r.matches)};break;
   }
   default:throw Error('INVALID_TOOL');
  }
  const r={id:s.id,state:'verified',receipt:{tool:s.tool,inputHash:hash(input),output,outputHash:hash(output)}};
  receipts.set(s.id,r);tasks.push(r);
 }
 return tasks;
}
// Separate offline implementation: no Worker import, scheduling, or network.
export function verifyStagingReceipt(text,jobId,approvedHash){
 check(typeof text==='string'&&Buffer.byteLength(text)<=maxReceiptBytes);
 check(typeof jobId==='string'&&id.test(jobId)&&typeof approvedHash==='string'&&digest.test(approvedHash));
 const job=JSON.parse(text);
 check(job?.state==='completed'&&job.id===jobId&&job.reviewHash===approvedHash);
 const m=job.manifest;
 check(exact(m,['schema','id','ownerBinding','expiresAt','graph'])&&m.id===jobId&&typeof m.ownerBinding==='string'&&digest.test(m.ownerBinding)&&Number.isSafeInteger(m.expiresAt)&&m.expiresAt>=0&&hash(m)===approvedHash);
 const kind=typeof m.schema==='string'?m.schema.match(/^eternyx-stage-(sample|totals|text|combined|composed)-v1$/)?.[1]:null;
 check(kind);
 validateGraph(kind,m.graph);
 const tasks=recompute(m.graph);
 const core={schema:'eternyx-stage-'+kind+'-result-v1',jobId,reviewHash:approvedHash,tasks,externalActions:false};
 check(equal(job.result,{...core,resultHash:hash(core)}));
 return {verified:true,jobId,reviewHash:approvedHash,verifiedTasks:tasks.length,output:tasks.at(-1).receipt.output};
}
