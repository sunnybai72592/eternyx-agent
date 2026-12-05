import test from 'node:test';
import assert from 'node:assert/strict';
import {startLocalWeb} from '../src/local-web.mjs';
import {openEngineeringRegistry} from '../src/engineering-registry.mjs';
import {openEngineeringJournal} from '../src/engineering-journal.mjs';
import {mkdtempSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const sample=eventId=>({eventId,spec:{title:'Synthetic stock',items:[{id:'old',label:'Pipe',quantity:3}]},operations:[{operation:'create',id:'new',label:'Valve',quantity:5},{operation:'update',id:'new',label:'Valve',quantity:8,expectedRevision:1},{operation:'delete',id:'old',expectedRevision:1}]});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
async function fixture(t,engineeringEnabled=false,engineeringRegistry=null,engineeringPipelineAdapter=null){
 const web=await startLocalWeb({port:0,engineeringEnabled,engineeringRegistry,engineeringPipelineAdapter});t.after(()=>web.close());
 const session=await(await fetch(web.origin+'/api/session')).json();
 const post=(path,body,headers={})=>fetch(web.origin+'/api/engineering/'+path,{method:'POST',headers:{Origin:web.origin,'X-Eternyx-Token':session.token,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 return {web,post,session};
}
test('local engineering is explicitly enabled and static assets retain CSP',async t=>{
 const {web,post,session}=await fixture(t);assert.equal(session.engineeringEnabled,false);
 const page=await fetch(web.origin+'/engineering');assert.equal(page.status,200);assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
 assert.match(await page.text(),/id="prepare-app"/);assert.equal((await fetch(web.origin+'/engineering.js')).status,200);
 assert.deepEqual(await(await post('status',{})).json(),{enabled:false,record:null,capacity:null});
 assert.equal((await post('prepare',sample('locked'))).status,400);
});
test('real local HTTP review, refresh, approval, receipt and one-use denial',async t=>{
 const {post,session}=await fixture(t,true);assert.equal(session.engineeringEnabled,true);
 const review=await(await post('prepare',sample('one'))).json();
 assert.equal(review.state,'awaiting_review');assert.equal(review.result,null);
 assert.equal((await post('prepare',sample('two'))).status,400);
 assert.equal((await post('execute',{...approve(review),confirmation:'yes'})).status,400);
 assert.equal((await(await post('status',{})).json()).record.reviewHash,review.reviewHash);
 const done=await(await post('execute',approve(review))).json();assert.equal(done.state,'completed',done.error);
 assert.equal(done.result.checks.at(-1).name,'independent-crud-ledger');
 assert.equal((await(await post('inspect',{id:review.id})).json()).result.resultHash,done.result.resultHash);
 assert.equal((await post('execute',approve(review))).status,400);
 const next=await(await post('prepare',sample('two'))).json();
 assert.equal((await post('inspect',{id:review.id})).status,400);
 assert.equal((await(await post('cancel',{id:next.id})).json()).state,'cancelled');
});
test('origin, token, scope injection and unknown operations fail closed',async t=>{
 const {post}=await fixture(t,true);
 assert.equal((await post('prepare',sample('a'),{Origin:'https://invalid.test'})).status,403);
 assert.equal((await post('prepare',sample('a'),{'X-Eternyx-Token':'wrong'})).status,403);
 assert.equal((await post('prepare',{...sample('a'),scope:{actor:'other',tenant:'other'}})).status,400);
 const bad=sample('a');bad.operations[0].operation='shell';assert.equal((await post('prepare',bad)).status,400);
 assert.equal((await post('unknown',{})).status,404);
});
test('shutdown cancels any active rehearsal and waits for cleanup',async t=>{
 const {web,post}=await fixture(t,true);
 const review=await(await post('prepare',sample('shutdown'))).json();
 const pending=post('execute',approve(review)).then(r=>r.json()).catch(()=>null);
 await web.close();await pending;
});

test('source export is gated by completed selected review and exact confirmation',async t=>{
 const {post}=await fixture(t,true);
 const r=await(await post('prepare',sample('package'))).json();
 const request={id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash};
 assert.equal((await post('export',request)).status,400);
 const done=await(await post('execute',approve(r))).json();assert.equal(done.state,'completed',done.error);
 assert.equal((await post('export',{...request,confirmation:'yes'})).status,400);
 assert.equal((await post('export',request,{Origin:'https://invalid.test'})).status,403);
 const response=await post('export',request);assert.equal(response.status,200);
 const pkg=await response.json();
 assert.equal(pkg.receipt.resultHash,done.result.resultHash);
 assert.deepEqual(pkg.files.map(f=>f.name),['server.mjs','spec.json']);
 const next=await(await post('prepare',sample('next-package'))).json();assert.equal(next.state,'awaiting_review');
 assert.equal((await post('export',request)).status,400);
});

const relationalSample=eventId=>({eventId,schema:{title:'Project tracker',entities:[{name:'projects',fields:[{name:'title',type:'text',maxBytes:80}]},{name:'tasks',fields:[{name:'project',type:'reference',target:'projects'},{name:'done',type:'boolean'}]}]},records:[{entity:'projects',id:'p1',values:{title:'Sample'}},{entity:'tasks',id:'t1',values:{project:'p1',done:false}}],operations:[{operation:'update',entity:'tasks',id:'t1',values:{project:'p1',done:true}}]});
test('relational designer shares the exact local approval boundary and returns verified HTTP evidence',async t=>{
 const {post}=await fixture(t,true);
 const review=await(await post('prepare-relational',relationalSample('relational'))).json();
 assert.equal(review.manifest.schema,'eternyx-relational-app-review-v1');assert.equal(review.result,null);
 assert.equal((await post('prepare',sample('blocked'))).status,400);
 assert.equal((await post('execute',{...approve(review),confirmation:'wrong'})).status,400);
 const result=await(await post('execute',approve(review))).json();
 assert.equal(result.state,'completed',result.error);assert.equal(result.result.foreignKeyViolations,0);
 assert.ok(result.result.checks.some(x=>x.name==='reopened-tasks'));
 assert.equal((await(await post('status',{})).json()).record.result.resultHash,result.result.resultHash);
 const exportReq={id:review.id,reviewHash:review.reviewHash,confirmation:'EXPORT '+review.reviewHash};
 assert.equal((await post('export',{...exportReq,confirmation:'wrong'})).status,400);
 const packageResponse=await post('export',exportReq);assert.equal(packageResponse.status,200);
 const pkg=await packageResponse.json();assert.equal(pkg.schema,'eternyx-relational-application-package-v1');
 assert.equal(pkg.receipt.resultHash,result.result.resultHash);
 assert.deepEqual(pkg.files.map(f=>f.name),['application.json','schema.sql','preview.html']);
 const next=await(await post('prepare',sample('template'))).json();
 assert.equal(next.manifest.schema,'eternyx-crud-app-review-v1');
 assert.equal((await post('inspect',{id:review.id})).status,400);
});
test('relational routes remain locked by default and reject invalid relationship or forged origin',async t=>{
 const locked=await fixture(t);assert.equal((await locked.post('prepare-relational',relationalSample('locked'))).status,400);
 const {post}=await fixture(t,true);
 const bad=relationalSample('invalid');bad.operations[0].values.project='missing';
 assert.equal((await post('prepare-relational',bad)).status,400);
 assert.equal((await post('prepare-relational',relationalSample('origin'),{Origin:'https://invalid.test'})).status,403);
 assert.equal((await(await post('status',{})).json()).record,null);
});

test('versioned upgrade uses shared review, actual rollback and commit, and package export',async t=>{
 const {post}=await fixture(t,true);
 const schema={title:'Project',entities:[{name:'projects',fields:[{name:'title',type:'text',maxBytes:80}]}]};
 const next=structuredClone(schema);next.entities[0].fields.push({name:'active',type:'boolean'});
 const request={eventId:'upgrade',applicationId:'project',baseVersion:1,before:{schema,records:[{entity:'projects',id:'p1',values:{title:'Test'}}]},steps:[{fromVersion:1,toVersion:2,afterSchema:next,defaults:[{entity:'projects',field:'active',value:true}]}]};
 const r=await(await post('prepare-upgrade',request)).json();assert.equal(r.state,'awaiting_review');
 assert.equal((await post('prepare',sample('blocked-by-upgrade'))).status,400);
 assert.equal((await post('execute',{...approve(r),confirmation:'wrong'})).status,400);
 const done=await(await post('execute',approve(r))).json();assert.equal(done.state,'completed',done.error);
 assert.equal(done.result.reopened.version,2);assert.equal(done.result.rollbackVerified,true);
 const pkg=await(await post('export',{id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash})).json();
 assert.equal(pkg.schema,'eternyx-application-upgrade-package-v1');assert.equal(pkg.receipt.resultHash,done.result.resultHash);
 assert.equal((await post('execute',approve(r))).status,400);
});

const projectSample=eventId=>({eventId,projectId:'sample',revision:1,objective:'Update count',files:[{path:'src/app.mjs',content:"import './count.mjs';\n"},{path:'src/count.mjs',content:'export const count = 1;\n'}],changes:[{path:'src/count.mjs',content:'export const count = 2;\n'}],assertions:[{id:'count',path:'src/count.mjs',kind:'contains',value:'count = 2'}]});
test('project workbench reviews, validates and exports exact source with scoped history',async t=>{
 const {post}=await fixture(t,true);
 const r=await(await post('prepare-project',projectSample('first'))).json();
 assert.equal(r.manifest.schema,'eternyx-project-release-review-v1');assert.equal(r.result,null);
 assert.deepEqual(r.manifest.plan.impact,['src/app.mjs','src/count.mjs']);
 assert.equal((await post('prepare',sample('blocked'))).status,400);
 assert.equal((await post('select-project',{id:r.id})).status,400);
 assert.equal((await post('execute',{...approve(r),confirmation:'wrong'})).status,400);
 const done=await(await post('execute',approve(r))).json();assert.equal(done.state,'completed',done.error);
 assert.equal(done.result.release.releaseGate,'passed');assert.equal(done.result.projectCodeExecuted,false);
 const pkg=await(await post('export',{id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash})).json();
 assert.equal(pkg.schema,'eternyx-project-release-package-v1');
 const h=await(await post('project-history',{})).json();assert.equal(h.records[0].releaseGate,'passed');assert.equal(h.records[0].manifest,undefined);
 const next=await(await post('prepare',sample('next'))).json();assert.equal((await post('select-project',{id:r.id})).status,400);
 await post('cancel',{id:next.id});
 const selected=await(await post('select-project',{id:r.id})).json();assert.equal(selected.result.resultHash,done.result.resultHash);
 assert.equal((await post('execute',approve(r))).status,400);
});
test('blocked project cannot export and history never bypasses local authorization',async t=>{
 const locked=await fixture(t);assert.equal((await locked.post('project-history',{})).status,400);
 const {post}=await fixture(t,true);
 const bad=projectSample('bad');bad.changes[0].content='export const count = ;';
 const r=await(await post('prepare-project',bad)).json();
 const done=await(await post('execute',approve(r))).json();assert.equal(done.result.release.releaseGate,'blocked');
 assert.equal((await post('export',{id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash})).status,400);
 assert.equal((await post('project-history',{}, {Origin:'https://invalid.test'})).status,403);
 assert.equal((await post('select-project',{id:'missing'})).status,400);
 const h=await(await post('project-history',{})).json();assert.equal(h.records[0].releaseGate,'blocked');
});

const registryScope={actor:'local-operator',tenant:'local'};
function registryFixture(t){
 const d=realpathSync(mkdtempSync(join(tmpdir(),'engineering-web-registry-')));
 const store=openEngineeringRegistry({mode:'local-rehearsal',directory:d,scope:registryScope});
 t.after(()=>{store.close();rmSync(d,{recursive:true,force:true});});return store;
}
async function passingProject(post,eventId){
 const r=await(await post('prepare-project',projectSample(eventId))).json();
 const done=await(await post('execute',approve(r))).json();assert.equal(done.result.release.releaseGate,'passed');return r;
}
test('registry web publication binds selected review, expected head and exact hash',async t=>{
 const registry=registryFixture(t),{post}=await fixture(t,true,registry);
 const r=await passingProject(post,'persistent');
 const draft=await(await post('registry-publish-preview',{id:r.id,reviewHash:r.reviewHash})).json();
 assert.equal(draft.expectedHead,null);
 const request={id:r.id,reviewHash:r.reviewHash,packageHash:draft.packageHash,expectedHead:null,confirmation:'PUBLISH '+draft.packageHash};
 assert.equal((await post('registry-publish',{...request,confirmation:'wrong'})).status,400);
 assert.equal((await post('registry-publish',{...request,packageHash:'0'.repeat(64)})).status,400);
 assert.equal((await post('registry-publish',request,{Origin:'https://invalid.test'})).status,403);
 const result=await(await post('registry-publish',request)).json();assert.equal(result.state,'published');assert.equal(result.revision,2);
 assert.equal((await post('registry-publish',request)).status,400);
 const history=await(await post('registry-history',{projectId:draft.projectId})).json();assert.equal(history.records.length,1);
 const inspected=await(await post('registry-inspect',{projectId:draft.projectId,revision:2})).json();assert.equal(inspected.packageHash,draft.packageHash);
 const comparison=await(await post('registry-compare',{projectId:draft.projectId,from:2,to:2})).json();assert.deepEqual(comparison.changes,[]);
 const next=await(await post('prepare',sample('pending'))).json();assert.equal(next.state,'awaiting_review');
 assert.equal((await post('registry-checkpoint',{projectId:draft.projectId,expectedHead:draft.packageHash,confirmation:'CHECKPOINT '+draft.packageHash})).status,400);
});
test('registry checkpoint and absent-project restore through bounded local HTTP',async t=>{
 const {post}=await fixture(t,true,registryFixture(t));
 const r=await passingProject(post,'checkpoint-web');
 const p=await(await post('registry-publish-preview',{id:r.id,reviewHash:r.reviewHash})).json();
 await post('registry-publish',{id:r.id,reviewHash:r.reviewHash,packageHash:p.packageHash,expectedHead:null,confirmation:'PUBLISH '+p.packageHash});
 const c=await(await post('registry-checkpoint',{projectId:p.projectId,expectedHead:p.packageHash,confirmation:'CHECKPOINT '+p.packageHash})).json();
 assert.equal(c.headHash,p.packageHash);
 assert.equal((await post('registry-restore-preview',{checkpoint:c})).status,400);
 const target=await fixture(t,true,registryFixture(t));
 const preview=await(await target.post('registry-restore-preview',{checkpoint:c})).json();assert.equal(preview.checkpointHash,c.checkpointHash);
 assert.equal((await target.post('registry-restore',{checkpoint:c,confirmation:'wrong'})).status,400);
 const done=await(await target.post('registry-restore',{checkpoint:c,confirmation:'RESTORE '+c.checkpointHash})).json();assert.equal(done.state,'restored');
 assert.equal((await target.post('registry-restore',{checkpoint:c,confirmation:'RESTORE '+c.checkpointHash})).status,400);
 assert.equal((await(await target.post('registry-list',{})).json()).projects[0].packageHash,p.packageHash);
});
test('registry is separately opt-in and blocked projects cannot prepare publication',async t=>{
 const disabled=await fixture(t,true);assert.deepEqual(await(await disabled.post('registry-list',{})).json(),{enabled:false,projects:[]});
 assert.equal((await disabled.post('registry-history',{projectId:'sample'})).status,400);
 const {post}=await fixture(t,true,registryFixture(t)),q=projectSample('blocked-registry');q.changes[0].content='export const count = ;';
 const r=await(await post('prepare-project',q)).json();await post('execute',approve(r));
 assert.equal((await post('registry-publish-preview',{id:r.id,reviewHash:r.reviewHash})).status,400);
});

const missionSample=eventId=>({eventId,projectId:'pipeline-sample',revision:1,objective:'Update count',files:[{path:'src/count.mjs',content:'export const count = 1;\n'},{path:'docs/notes.md',content:'Unselected fixture'}],stages:[{id:'count',objective:'Update count to 2',paths:['src/count.mjs'],dependsOn:[],assertions:[{id:'new-count',path:'src/count.mjs',kind:'contains',value:'count = 2'}]}]});
const stepApproval=(r,verb)=>({id:r.id,reviewHash:r.review.reviewHash,confirmation:verb+' '+r.review.reviewHash});
const goodProposal=JSON.stringify({changes:[{path:'src/count.mjs',content:'export const count = 2;\n'}]});
test('engineering pipeline HTTP review, selected-source inference, final validation and verified export',async t=>{
 const calls=[],{post}=await fixture(t,true,null,{generate:async request=>{calls.push(request);return goodProposal;}});
 let r=await(await post('pipeline-prepare',missionSample('one'))).json();assert.equal(r.state,'awaiting_plan');assert.equal(calls.length,0);
 assert.equal((await post('prepare',sample('blocked-by-pipeline'))).status,400);
 assert.equal((await post('pipeline-start',{...stepApproval(r,'START'),confirmation:'wrong'})).status,400);
 r=await(await post('pipeline-start',stepApproval(r,'START'))).json();assert.equal(r.state,'awaiting_inference');assert.equal(calls.length,0);
 assert.equal((await post('pipeline-infer',stepApproval(r,'INFER'),{Origin:'https://invalid.test'})).status,403);
 r=await(await post('pipeline-infer',stepApproval(r,'INFER'))).json();assert.equal(r.state,'awaiting_validation');assert.equal(calls.length,1);
 assert.deepEqual(JSON.parse(calls[0].projectContext).map(f=>f.path),['src/count.mjs']);
 assert.equal((await(await post('pipeline-status',{})).json()).record.review.reviewHash,r.review.reviewHash);
 r=await(await post('pipeline-validate',stepApproval(r,'VALIDATE'))).json();assert.equal(r.state,'awaiting_final');
 r=await(await post('pipeline-finalize',stepApproval(r,'FINALIZE'))).json();assert.equal(r.state,'completed',r.error);
 const e={id:r.id,resultHash:r.result.resultHash,confirmation:'EXPORT '+r.result.resultHash};
 assert.equal((await post('pipeline-export',{...e,confirmation:'wrong'})).status,400);
 const output=await(await post('pipeline-export',e)).json();assert.equal(output.package.packageHash,r.result.packageHash);assert.equal(output.receipt.published,false);
 const h=await(await post('pipeline-status',{})).json();assert.equal(h.history[0].state,'completed');
 assert.equal((await(await post('pipeline-select',{id:r.id})).json()).result.resultHash,r.result.resultHash);
 assert.equal((await post('prepare',sample('after-pipeline'))).status,200);
});
test('pipeline is independently locked, cannot replace ordinary pending review',async t=>{
 const locked=await fixture(t,true);
 assert.equal((await(await locked.post('pipeline-status',{})).json()).enabled,false);
 assert.equal((await locked.post('pipeline-prepare',missionSample('locked'))).status,400);
 const {post}=await fixture(t,true,null,{generate:async()=>goodProposal});
 const ordinary=await(await post('prepare',sample('pending'))).json();
 assert.equal((await post('pipeline-prepare',missionSample('blocked'))).status,400);
 await post('cancel',{id:ordinary.id});
 assert.equal((await post('pipeline-prepare',missionSample('ready'))).status,200);
});
test('cancelled inference drains before another shared engineering review is admitted',async t=>{
 let resolve,entered;const started=new Promise(r=>{entered=r;});
 const {post}=await fixture(t,true,null,{generate:()=>{entered();return new Promise(r=>{resolve=r;});}});
 let r=await(await post('pipeline-prepare',missionSample('cancel'))).json();
 r=await(await post('pipeline-start',stepApproval(r,'START'))).json();
 const work=post('pipeline-infer',stepApproval(r,'INFER'));await started;
 try{
  assert.equal((await(await post('pipeline-cancel',{id:r.id})).json()).state,'cancelled');
  assert.equal((await(await post('pipeline-status',{})).json()).pending,true);
  assert.equal((await post('prepare',sample('still-draining'))).status,400);
 }finally{resolve(goodProposal);}
 assert.equal((await(await work).json()).state,'cancelled');
 assert.equal((await post('prepare',sample('drained'))).status,200);
});

test('durable Engineering HTTP mission survives server restart and requires new approval',async t=>{
 const directory=realpathSync(mkdtempSync(join(tmpdir(),'engineering-http-journal-'))),scope={actor:'local-operator',tenant:'local'};
 let web=null,journal=null,calls=0;
 t.after(async()=>{try{await web?.close();}finally{journal?.close();rmSync(directory,{recursive:true,force:true});}});
 async function launch(){
  journal=openEngineeringJournal({mode:'local-rehearsal',directory,scope});
  web=await startLocalWeb({port:0,engineeringEnabled:true,engineeringPipelineJournal:journal,engineeringPipelineAdapter:{generate:async()=>{calls++;return goodProposal;}}});
  const session=await(await fetch(web.origin+'/api/session')).json();
  return (path,body,headers={})=>fetch(web.origin+'/api/engineering/'+path,{method:'POST',headers:{Origin:web.origin,'X-Eternyx-Token':session.token,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 }
 let post=await launch();
 let r=await(await post('pipeline-prepare',missionSample('durable-http'))).json();
 r=await(await post('pipeline-start',stepApproval(r,'START'))).json();
 r=await(await post('pipeline-infer',stepApproval(r,'INFER'))).json();
 assert.equal(r.state,'awaiting_validation');assert.equal(calls,1);
 const old=stepApproval(r,'VALIDATE');
 await web.close();web=null;journal.close();journal=null;
 post=await launch();const status=await(await post('pipeline-status',{})).json();
 assert.equal(status.durable,true);r=status.record;assert.equal(r.state,'awaiting_recovery');assert.equal(calls,1);
 assert.equal((await post('pipeline-validate',old)).status,400);
 assert.equal((await post('pipeline-recover',stepApproval(r,'RECOVER'),{Origin:'https://invalid.test'})).status,403);
 r=await(await post('pipeline-recover',stepApproval(r,'RECOVER'))).json();assert.equal(r.state,'awaiting_validation');assert.notEqual(r.review.reviewHash,old.reviewHash);
 r=await(await post('pipeline-validate',stepApproval(r,'VALIDATE'))).json();assert.equal(r.state,'awaiting_final');
 r=await(await post('pipeline-finalize',stepApproval(r,'FINALIZE'))).json();assert.equal(r.state,'completed',r.error);assert.equal(calls,1);
 const audit=await(await post('pipeline-journal',{id:r.id})).json();assert.ok(audit.entries.some(x=>x.action==='begin:recover'&&x.approvalHash));
 const pkg=await(await post('pipeline-export',{id:r.id,resultHash:r.result.resultHash,confirmation:'EXPORT '+r.result.resultHash})).json();assert.equal(pkg.package.packageHash,r.result.packageHash);
});
