// Release performance and resource ceiling measurement.
//
// The gate is deliberately small and local: it measures the representative
// operator workloads the product actually runs (catalog, reviewed mission
// execution, durable queue dispatch, memory write, audit append) and asserts
// explicit latency and resource ceilings.
//
// No third party dependency, no network, no model call. The ceilings are the
// release contract, so a regression that makes the agent slow or heavy fails
// the gate instead of shipping.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {startLocalWeb} from './local-web.mjs';
import {openObjectiveQueue} from './objective-queue.mjs';
import {openMemoryStore} from './memory.mjs';
import {openAuditChain} from './audit-chain.mjs';
import {randomBytes} from 'node:crypto';
export const PERFORMANCE_CEILINGS=Object.freeze({
 // Ceiling per measured operation, in milliseconds, at the 95th percentile.
 'operations.catalog':400,
 'operations.reviewed-mission':1200,
 'durable-queue.submit-and-dispatch':4000,
 'memory.write-and-read':400,
 'audit.append-and-verify':400,
 // Peak resident set size of the measuring process, in megabytes.
 peakRssMb:1024,
 // Peak heap used by the measuring process, in megabytes.
 peakHeapMb:512,
 // A single operation may never exceed this, regardless of percentile.
 maxSingleOperationMs:8000
});
const percentile=(values,p)=>{
 if(!values.length)return 0;
 const sorted=[...values].sort((a,b)=>a-b);
 const rank=Math.ceil((p/100)*sorted.length)-1;
 return sorted[Math.min(Math.max(rank,0),sorted.length-1)];
};
const rssMb=()=>process.memoryUsage().rss/1048576;
const heapMb=()=>process.memoryUsage().heapUsed/1048576;
// Require all limits: an omitted, NaN or infinite limit must never disable a gate.
export function validatePerformanceCeilings(ceilings){
 const keys=Object.keys(PERFORMANCE_CEILINGS);
 if(!ceilings||typeof ceilings!=='object'||Array.isArray(ceilings)||
    Object.keys(ceilings).length!==keys.length||
    !keys.every(k=>Object.hasOwn(ceilings,k)&&Number.isFinite(ceilings[k])&&ceilings[k]>=0))
  throw Error('INVALID_PERFORMANCE_CEILINGS');
 return Object.freeze(Object.fromEntries(keys.map(k=>[k,ceilings[k]])));
}
export async function measureReleasePerformance({iterations=5,ceilings=PERFORMANCE_CEILINGS,dir=tmpdir()}={}){
 if(!Number.isSafeInteger(iterations)||iterations<1||iterations>50)throw Error('INVALID_PERFORMANCE_ITERATIONS');
 const limits=validatePerformanceCeilings(ceilings);
 // The optional directory is a parent, never a disposable directory itself.
 // Only remove a newly created scratch child, even on failure.
 const scratch=mkdtempSync(join(dir,'eternyx-performance-'));
 const samples=new Map();
 let queue=null,server=null,peakRss=0,peakHeap=0;
 const track=()=>{
  peakRss=Math.max(peakRss,rssMb());
  peakHeap=Math.max(peakHeap,heapMb());
 };
 const record=(name,ms)=>{
  if(!samples.has(name))samples.set(name,[]);
  samples.get(name).push(ms);
  track();
 };
 try{
  queue=openObjectiveQueue(join(scratch,'queue.sqlite'),{mode:'local-rehearsal'});
  track();
  server=await startLocalWeb({port:0,queueStore:queue});
  const token=(await(await fetch(server.origin+'/api/session')).json()).token;
  const post=async(route,body)=>{
   const r=await fetch(server.origin+'/api/operations/'+route,{method:'POST',headers:{Origin:server.origin,'X-Eternyx-Token':token,'Content-Type':'application/json'},body:JSON.stringify(body)});
   assert.equal(r.status,200,route);
   return r.json();
  };
  const catalog=await post('catalog',{});
  const mission=catalog.examples['compute.mission'];
  assert.ok(mission,'the catalog must expose the compute mission example');
  let memory=null,audit=null;
  const scope={actor:'performance-operator',tenant:'local'};
  try{
   memory=openMemoryStore(join(scratch,'memory.sqlite'));
   audit=openAuditChain(join(scratch,'audit.sqlite'),{key:randomBytes(48)});
   track();
   for(let i=0;i<iterations;i++){
    let t=performance.now();
    await post('catalog',{});
    record('operations.catalog',performance.now()-t);
    t=performance.now();
    const prepared=await post('prepare',{eventId:'performance-'+i,capability:'compute.mission',input:mission});
    assert.equal(prepared.state,'awaiting_review');
    const executed=await post('execute',{id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
    assert.equal(executed.state,'completed');
    record('operations.reviewed-mission',performance.now()-t);
    t=performance.now();
    const submitted=await post('queue/submit',{eventId:'performance-queue-'+i,priority:1,mission});
    await post('queue/approve',{id:submitted.id,reviewHash:submitted.reviewHash,confirmation:'APPROVE '+submitted.reviewHash});
    const dispatched=await post('queue/dispatch',{confirmation:'DISPATCH_NEXT_APPROVED'});
    assert.equal(dispatched.record.state,'completed');
    record('durable-queue.submit-and-dispatch',performance.now()-t);
    t=performance.now();
    const saved=memory.scope(scope).save({kind:'note',title:'Performance probe',body:'Measured on the local runtime'});
    assert.ok(memory.scope(scope).list().some(entry=>entry.id===saved.id&&entry.revision>=1));
    record('memory.write-and-read',performance.now()-t);
    t=performance.now();
    const entry=audit.append(scope,'performance.probe',{iteration:i});
    assert.equal(audit.verify().valid,true);
    assert.ok(entry.entryHash);
    record('audit.append-and-verify',performance.now()-t);
   }
  }finally{try{memory?.close();}finally{audit?.close();}}
  // Compare unrounded values. Display rounding cannot turn a breach into a pass.
  const measurements=[],violations=[];
  const workloads=Object.keys(PERFORMANCE_CEILINGS).filter(k=>k.includes('.'));
  assert.equal(samples.size,workloads.length,'every workload must be measured');
  for(const id of workloads){
   const values=samples.get(id);
   assert.ok(values?.length===iterations&&values.every(v=>Number.isFinite(v)&&v>=0),'invalid samples: '+id);
   const p95=percentile(values,95),max=Math.max(...values);
   measurements.push({id,iterations:values.length,p50Ms:Math.round(percentile(values,50)),p95Ms:Math.round(p95),maxMs:Math.round(max)});
   if(p95>limits[id])violations.push({id,kind:'p95',measuredMs:p95,limitMs:limits[id]});
   if(max>limits.maxSingleOperationMs)violations.push({id,kind:'max',measuredMs:max,limitMs:limits.maxSingleOperationMs});
  }
  measurements.sort((a,b)=>a.id.localeCompare(b.id));
  const peakRssMbValue=Math.round(peakRss*10)/10,peakHeapMbValue=Math.round(peakHeap*10)/10;
  if(peakRss>limits.peakRssMb)violations.push({id:'process',kind:'peak-rss',measuredMb:peakRss,limitMb:limits.peakRssMb});
  if(peakHeap>limits.peakHeapMb)violations.push({id:'process',kind:'peak-heap',measuredMb:peakHeap,limitMb:limits.peakHeapMb});
  return {schema:'eternyx-release-performance-v1',state:violations.length?'failed':'passed',iterations,measurements,peakRssMb:peakRssMbValue,peakHeapMb:peakHeapMbValue,violations};
 }finally{
  try{await server?.close();}catch{}
  try{queue?.close();}finally{rmSync(scratch,{recursive:true,force:true});}
 }
}
