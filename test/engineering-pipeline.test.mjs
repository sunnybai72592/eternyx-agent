import test from 'node:test';
import assert from 'node:assert/strict';
import {createEngineeringPipeline,compileEngineeringPipeline} from '../src/engineering-pipeline.mjs';
import {verifyProjectReleasePackage,replayProjectReleasePackage} from '../src/project-release-engine.mjs';
const scope={actor:'operator',tenant:'local'};
function request(eventId='pipeline'){
 return {eventId,projectId:'sample',revision:3,objective:'Update count and label',files:[{path:'src/count.mjs',content:'export const count=1;\n'},{path:'src/label.mjs',content:"import {count} from './count.mjs';\nexport const label='old';\n"},{path:'docs/notes.md',content:'Private unrelated note'}],stages:[
 {id:'label',objective:'Update label',paths:['src/label.mjs'],dependsOn:['count'],assertions:[{id:'label-new',path:'src/label.mjs',kind:'contains',value:"label='new'"}]},
 {id:'count',objective:'Update count',paths:['src/count.mjs'],dependsOn:[],assertions:[{id:'count-new',path:'src/count.mjs',kind:'contains',value:'count=2'}]}
 ]};
}
const approve=(r,verb)=>({id:r.id,reviewHash:r.review.reviewHash,confirmation:verb+' '+r.review.reviewHash});
const replacement=(path,content)=>JSON.stringify({changes:[{path,content}]});
const countGood=replacement('src/count.mjs','export const count=2;\n');
const labelGood=replacement('src/label.mjs',"import {count} from './count.mjs';\nexport const label='new';\n");
function make(outputs=[countGood,labelGood],opts={}){
 const calls=[];const pipeline=createEngineeringPipeline({mode:'local-rehearsal',scope,adapter:{generate:async r=>{calls.push(r);return outputs.shift();}},...opts});return {pipeline,calls};
}
async function stage(p,r){r=await p.propose(scope,approve(r,'INFER'));assert.equal(r.state,'awaiting_validation',r.error);return p.validate(scope,approve(r,'VALIDATE'));}
test('topological objective stages and bounded source admission',()=>{
 const p=compileEngineeringPipeline(request());assert.deepEqual(p.stages.map(s=>s.id),['count','label']);
 for(const mutate of [q=>q.stages[1].dependsOn=['label'],q=>q.stages[0].dependsOn=['missing'],q=>q.stages[0].paths=['src/secret.mjs'],q=>q.stages[0].assertions=[],q=>q.stages[0].assertions[0].id='count-new']){
  const q=request();mutate(q);assert.throws(()=>compileEngineeringPipeline(q));
 }
});
test('complete reviewed pipeline uses only selected source, real syntax validation and final verified package',async()=>{
 const {pipeline:p,calls}=make();let r=p.prepare(scope,request());
 assert.equal(calls.length,0);assert.equal(r.state,'awaiting_plan');
 r=p.start(scope,approve(r,'START'));assert.equal(calls.length,0);
 assert.equal(r.review.manifest.payload.stageId,'count');
 r=await stage(p,r);assert.equal(r.state,'awaiting_inference');assert.equal(r.review.manifest.payload.stageId,'label');
 r=await stage(p,r);assert.equal(r.state,'awaiting_final');
 assert.equal(calls.length,2);assert.deepEqual(calls.map(c=>JSON.parse(c.projectContext).map(f=>f.path)),[['src/count.mjs'],['src/label.mjs']]);
 assert.ok(calls.every(c=>!c.projectContext.includes('Private unrelated note')));
 r=p.finalize(scope,approve(r,'FINALIZE'));assert.equal(r.state,'completed',r.error);
 assert.equal(r.result.targetRevision,4);assert.equal(r.result.stages.length,2);assert.equal(r.result.published,false);
 assert.equal(p.verify(scope,r.id,r.result),true);
 const output=p.exportRelease(scope,{id:r.id,resultHash:r.result.resultHash,confirmation:'EXPORT '+r.result.resultHash});
 assert.equal(verifyProjectReleasePackage(output.package).resultHash,r.result.finalReceiptHash);
 assert.equal(replayProjectReleasePackage(output.package,'REPLAY '+output.package.packageHash).state,'reproduced');
 assert.equal(output.package.manifest.plan.patchManifest.changes.length,2);
});
test('failed syntax leaves passing baseline untouched; one separately approved correction can recover',async()=>{
 const {pipeline:p,calls}=make([replacement('src/count.mjs','export const count=;\n'),countGood,labelGood]);
 let r=p.start(scope,approve(p.prepare(scope,request()),'START'));
 r=await stage(p,r);assert.equal(r.state,'awaiting_inference');assert.equal(r.attempt,2);
 assert.equal(r.current.find(f=>f.path==='src/count.mjs').content,'export const count=1;\n');
 assert.equal(r.history[0].state,'blocked');assert.deepEqual(r.history[0].diagnosis.syntax,['src/count.mjs']);
 assert.equal(calls.length,1);
 r=await stage(p,r);assert.equal(r.state,'awaiting_inference');assert.match(calls[1].objective,/Prior attempt did not pass/);
 r=await stage(p,r);r=p.finalize(scope,approve(r,'FINALIZE'));assert.equal(r.state,'completed',r.error);assert.equal(r.history.length,3);
});
test('second failed correction blocks delivery; unselected output never becomes a proposal',async()=>{
 const {pipeline:p,calls}=make([replacement('docs/notes.md','changed'),replacement('src/count.mjs','export const count=;\n')]);
 let r=p.start(scope,approve(p.prepare(scope,request()),'START'));
 r=await p.propose(scope,approve(r,'INFER'));assert.equal(r.state,'awaiting_inference');assert.equal(r.attempt,2);
 r=await stage(p,r);assert.equal(r.state,'blocked');assert.equal(r.result,null);assert.equal(calls.length,2);
 assert.throws(()=>p.exportRelease(scope,{id:r.id,resultHash:'x',confirmation:'EXPORT x'}),/PIPELINE_RUN_INACTIVE/);
});
test('later stages cannot regress earlier assertions',async()=>{
 const q=request();q.stages[0].paths=['src/count.mjs','src/label.mjs'];
 const bad=JSON.stringify({changes:[{path:'src/count.mjs',content:'export const count=9;\n'},{path:'src/label.mjs',content:"export const label='new';\n"}]});
 const {pipeline:p}=make([countGood,bad,labelGood]);let r=p.start(scope,approve(p.prepare(scope,q),'START'));
 r=await stage(p,r);r=await stage(p,r);assert.equal(r.attempt,2);assert.deepEqual(r.history.at(-1).diagnosis.assertions,['count-new']);
 assert.equal(r.current.find(f=>f.path==='src/count.mjs').content,'export const count=2;\n');
 r=await stage(p,r);r=p.finalize(scope,approve(r,'FINALIZE'));assert.equal(r.state,'completed');
});
test('scope, one-use approvals, detached reviews, expiry and event conflict',async()=>{
 let t=1;const {pipeline:p,calls}=make([countGood],{clock:()=>t});
 const initial=p.prepare(scope,request());const a=approve(initial,'START');
 initial.plan.stages[0].objective='tampered';
 assert.throws(()=>p.start({actor:'other',tenant:'local'},a),/PIPELINE_SCOPE_DENIED/);
 assert.throws(()=>p.start(scope,{...a,confirmation:'yes'}),/PIPELINE_APPROVAL_REQUIRED/);
 const r=p.start(scope,a);assert.throws(()=>p.start(scope,a),/PIPELINE_RUN_INACTIVE/);
 await assert.rejects(p.propose(scope,approve(r,'VALIDATE')),/PIPELINE_APPROVAL_REQUIRED/);
 const q=request();q.objective='different';assert.throws(()=>p.prepare(scope,q),/PIPELINE_EVENT_CONFLICT/);
 t+=300000;await assert.rejects(p.propose(scope,approve(r,'INFER')),/PIPELINE_RUN_INACTIVE/);assert.equal(calls.length,0);
});
test('cancel in-flight inference discards late output and never auto-retries',async()=>{
 let resolve;const {pipeline:p}=make([],{adapter:{generate:()=>new Promise(r=>{resolve=r;})}});
 let r=p.start(scope,approve(p.prepare(scope,request()),'START'));
 const task=p.propose(scope,approve(r,'INFER'));assert.equal(p.inspect(scope,r.id).state,'inferencing');
 assert.equal(p.cancel(scope,r.id).state,'cancelled');resolve(countGood);
 r=await task;assert.equal(r.state,'cancelled');assert.equal(r.history.length,0);assert.equal(r.result,null);
});
