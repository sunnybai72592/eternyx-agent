import {reconcileReceipts} from '../src/staging-receipt-batch.mjs';
import {writeFileSync} from 'node:fs';
import {verifyStagingReceipt} from '../src/staging-receipt.mjs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Script} from 'node:vm';
import {createStagingWorker,selectReadyWave,adaptiveDecision,capabilityCatalog,preflightCapabilityGraph} from '../staging/worker.mjs';

const schema=readFileSync(new URL('../staging/001-sample-jobs.sql',import.meta.url),'utf8');
const host='eternyx-agent-private-staging.example.workers.dev',origin='https://'+host,aud='0'.repeat(64);
const owner='baea44de-405a-4ef8-bc5b-fc9b5752fc0d', neighbor='3b14d503-4155-48c3-b87d-53f364eba744';
const actor=(user_uuid,audience=aud,email=user_uuid===neighbor?'neighbor@example.com':'fixture@example.com')=>({access:{aud:audience,getIdentity:async()=>({user_uuid,email})}});
const cron={cron:'* * * * *'};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'private-stage-fixture-')),path=join(dir,'test.sqlite');
 let now=Date.now(),db;
 const open=()=>{
  db=new DatabaseSync(path);db.exec(schema);
  return {prepare(sql){return {bind(...args){
   const stmt=db.prepare(sql);
   return {
    async first(){return stmt.get(...args)??null;},
    async all(){return {results:stmt.all(...args)};},
    async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};}
   };
  }};}};
 };
 const env={STAGING_HOST:host,ACCESS_AUD:aud,STAGING_ALLOW_EMAILS:'fixture@example.com,neighbor@example.com',STAGE_DB:open(),STAGING_PHASE:'active',STAGING_EXPIRES_AT:String(now+3_600_000)};
 const worker=()=>createStagingWorker({clock:()=>now});
 const request=(action,body={},ctx=actor(owner),headers={})=>worker().fetch(new Request(origin+'/api/'+action,{
  method:'POST',headers:{'Content-Type':'application/json',origin,'X-Eternyx-Staging':'1',...headers},body:JSON.stringify(body)
 }),env,ctx);
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
 return {env,request,worker,tick:ms=>now+=ms,db:()=>db,reopen:()=>{db.close();env.STAGE_DB=open();}};
}
const review=job=>({id:job.id,reviewHash:job.reviewHash,confirmation:job.approvalCommand});
test('operator reconciles all five exported mission types as one owner-scoped batch',async t=>{
 const f=fixture(t);
 for(const file of ['002-reconcile-totals','003-text-analysis','004-combined-mission','005-composed-mission'])
  f.db().exec(readFileSync(new URL('../staging/'+file+'.sql',import.meta.url),'utf8'));
 const refs=[], receipts=[];
 for(const input of [{},{values:[12,-4],expected:9},{text:'alpha beta',expectedWords:2},
  {values:[0],expected:0,text:'alpha',expectedWords:2},
  {objective:'Batch example',tasks:[{id:'compute',tool:'math.sum',input:{values:[4]},dependsOn:[]}]}]){
  const prepared=await f.request('prepare',input);
  assert.equal(prepared.status,201);
  const job=await prepared.json();
  refs.push(JSON.stringify({schema:'eternyx-review-reference-v1',jobId:job.id,reviewHash:job.reviewHash,ownerBinding:job.manifest.ownerBinding}));
  assert.equal((await f.request('approve',review(job))).status,200);
  await f.worker().scheduled(cron,f.env);
  receipts.push(await (await f.request('inspect',{id:job.id})).text());
 }
 const report=reconcileReceipts(refs,receipts);
 assert.equal(report.complete,true);assert.equal(report.verifiedTasks,12);assert.equal(report.failedComparisons,2);
 assert.deepEqual(report,reconcileReceipts(refs.toReversed(),receipts.toReversed()));
 const {reportHash,...body}=report;
 assert.equal(reportHash,createHash('sha256').update(JSON.stringify(body)).digest('hex'));
 assert.ok(!JSON.stringify(report).includes('alpha'));
 assert.equal(reconcileReceipts(refs,[]).rows.filter(x=>x.status==='missing').length,5);
 const mixed=reconcileReceipts(refs.slice(0,2),[receipts[0],receipts[0],receipts[2],'invalid']);
 assert.equal(mixed.complete,false);assert.equal(mixed.unexpected,1);assert.equal(mixed.unreadable,1);
 assert.deepEqual(mixed.rows.map(x=>x.status).sort(),['duplicate','missing']);
 const altered=JSON.parse(receipts[0]);altered.result.tasks[0].receipt.output.sum++;
 assert.equal(reconcileReceipts([refs[0]],[JSON.stringify(altered)]).rows[0].status,'invalid');
 const foreign={...JSON.parse(refs[0]),ownerBinding:'f'.repeat(64)};
 assert.throws(()=>reconcileReceipts([JSON.stringify(foreign),refs[1]],[]),/MIXED_REVIEW_OWNERS/);
 assert.equal(reconcileReceipts([JSON.stringify(foreign)],[receipts[0]]).rows[0].status,'invalid');
 assert.throws(()=>reconcileReceipts([refs[0],refs[0]],[]),/DUPLICATE_REVIEW/);

 const dir=mkdtempSync(join(tmpdir(),'receipt-batch-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const write=(name,content)=>{const p=join(dir,name);writeFileSync(p,content);return p;};
 const ref=write('review.json',refs[0]), receipt=write('receipt.json',receipts[0]);
 const cli=(...args)=>spawnSync(process.execPath,['src/staging-receipt-batch-cli.mjs',...args],{encoding:'utf8'});
 const ok=cli('--reviews',ref,'--receipts',receipt);
 assert.equal(ok.status,0,ok.stderr);assert.deepEqual(JSON.parse(ok.stdout),reconcileReceipts([refs[0]],[receipts[0]]));
 assert.equal(cli('--reviews',ref,'--receipts').status,1);
 assert.equal(cli('--reviews',ref,'--receipts',write('bad.json',Buffer.from([255]))).status,2);
 assert.equal(cli('--reviews',ref,'--receipts',write('large.json',' '.repeat(32769))).status,2);
});

test('served review-reference action saves only the selected pending job and does not approve it',async t=>{
 const f=fixture(t), first=await (await f.request('prepare')).json(), second=await (await f.request('prepare')).json();
 const nodes=new Map(),downloads=[];
 function node(){return {options:[],value:'',replaceChildren(){},append(){},remove(){},click(){downloads.push(this.download);}};}
 const document={getElementById(id){if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);},
  createElement:node,addEventListener(){},body:node()};
 const script=await (await f.worker().fetch(new Request(origin+'/stage.js'),f.env,actor(owner))).text();
 let blob;
 const ctx={document,Blob,URL:{createObjectURL(value){blob=value;return 'blob:test';},revokeObjectURL(){}},
  fetch:async()=>({ok:true,json:async()=>({executionEnabled:true,jobs:[]})}),setTimeout:()=>0,clearTimeout(){},
  first,second};
 const run=new Script(script+"\n;({draw,save:()=>document.getElementById('save-review').onclick()})");
 const controls=run.runInNewContext(ctx);
 await new Promise(r=>setImmediate(r));
 controls.draw(first);controls.draw(second);controls.save();
 assert.deepEqual(downloads,['eternyx-review-'+second.id+'.json']);
 const saved=JSON.parse(await blob.text());
 assert.deepEqual(saved,{schema:'eternyx-review-reference-v1',jobId:second.id,reviewHash:second.reviewHash,ownerBinding:second.manifest.ownerBinding});
 assert.equal((await (await f.request('inspect',{id:second.id})).json()).state,'awaiting_review');
 controls.draw(null);controls.save();assert.equal(downloads.length,1);
});

test('staging is locked unless exact origin, Access audience, native identity and activation window match',async t=>{
 const f=fixture(t);
 const request=new Request(origin);
 assert.equal((await f.worker().fetch(request,{},actor(owner))).status,503);
 assert.equal((await f.worker().fetch(request,f.env,{})).status,403);
 assert.equal((await f.worker().fetch(new Request(origin,{headers:{'cf-access-jwt-assertion':'fake'}}),f.env,{})).status,403);
 assert.equal((await f.worker().fetch(request,f.env,actor(owner,'wrong-app'))).status,403);
 assert.equal((await f.worker().fetch(request,f.env,actor(''))).status,403);
 assert.equal((await f.worker().fetch(request,f.env,actor(owner,aud,'unlisted@example.com'))).status,403);
 assert.equal((await f.worker().fetch(request,{...f.env,STAGING_ALLOW_EMAILS:undefined},actor(owner))).status,503);
 assert.equal((await f.worker().fetch(new Request('https://another.workers.dev'),f.env,actor(owner))).status,404);
 const ok=await f.worker().fetch(request,f.env,actor(owner));
 assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');assert.match(await ok.text(),/Private Staging/);
 const s=await f.worker().fetch(new Request(origin+'/stage.js'),f.env,actor(owner));
 assert.ok(new Script(await s.text()));
 assert.equal((await f.request('prepare',{},actor(owner),{Origin:'https://example.net'})).status,403);
 assert.equal((await f.request('prepare',{},actor(owner),{'X-Eternyx-Staging':'0'})).status,403);
 assert.equal((await f.request('prepare',{graph:{tasks:[]}})).status,400);
 assert.equal((await f.request('prepare',{x:'x'.repeat(2048)})).status,400);
 assert.equal((await f.request('dispatch')).status,404);
 f.env.STAGING_PHASE='admission';
 assert.deepEqual(await (await f.request('list')).json(),{executionEnabled:false,jobs:[]});
 assert.equal((await f.request('prepare')).status,503);
 await f.worker().scheduled(cron,f.env);
 assert.equal(f.db().prepare('SELECT count(*) AS n FROM agent_stage_jobs').get().n,0);
});
test('signed-in owner approves exact graph; autonomous tick runs once and receipts survive restart',async t=>{
 const f=fixture(t);
 const job=await (await f.request('prepare')).json();
 assert.equal(job.state,'awaiting_review');assert.equal(job.result,null);
 assert.notEqual(job.manifest.ownerBinding,owner);
 assert.equal((await f.request('approve',{...review(job),confirmation:'APPROVE'})).status,403);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'awaiting_review');
 assert.deepEqual((await (await f.request('list',{},actor(neighbor))).json()).jobs,[]);
 assert.equal((await f.request('inspect',{id:job.id},actor(neighbor))).status,404);
 assert.equal((await f.request('approve',review(job),actor(neighbor))).status,404);
 assert.equal((await f.request('cancel',{id:job.id},actor(neighbor))).status,404);
 const other=await (await f.request('prepare')).json();
 assert.equal((await f.request('approve',{...review(job),id:other.id})).status,403);
 assert.equal((await f.request('cancel',{id:other.id})).status,200);
 assert.equal((await f.request('approve',review(job))).status,200);
 assert.equal((await f.request('approve',review(job))).status,409);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).result,null);
 // The scheduler runs without any authenticated requests or browser.
 await f.worker().scheduled({cron:'@hourly'},f.env);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'approved');
 await Promise.all([f.worker().scheduled(cron,f.env),f.worker().scheduled(cron,f.env)]);
 f.reopen();
 const done=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(done.id,job.id);assert.equal(done.state,'completed');assert.equal(done.result.externalActions,false);
 assert.deepEqual(done.result.tasks.map(x=>[x.id,x.state,x.receipt.output.sum]),[['total','verified',45],['check','verified',45]]);
 f.tick(60_000);await f.worker().scheduled(cron,f.env);
 assert.deepEqual(await (await f.request('inspect',{id:job.id})).json(),done);
 assert.equal((await f.request('inspect',{id:job.id},actor(neighbor))).status,404);
 assert.equal((await f.request('approve',review(job))).status,409);
 assert.equal((await f.request('cancel',{id:job.id})).status,409);
 f.db().prepare("UPDATE agent_stage_jobs SET result='{}' WHERE id=?").run(job.id);
 assert.equal((await f.request('inspect',{id:job.id})).status,503);
});
test('bounded grants expire, stale claims are never retried, and account cap fails closed',async t=>{
 const f=fixture(t);
 const first=await (await f.request('prepare')).json(),second=await (await f.request('prepare')).json();
 assert.equal((await f.request('approve',review(first))).status,200);
 // Simulate a process that died immediately after the atomic claim.
 f.db().prepare("UPDATE agent_stage_jobs SET state='running',claimed_at=created_at WHERE id=?").run(first.id);
 f.tick(300_000);
 assert.equal((await f.request('approve',review(second))).status,409);
 await f.worker().scheduled(cron,f.env);
 const view=async job=>(await f.request('inspect',{id:job.id})).json();
 assert.equal((await view(first)).state,'interrupted');assert.equal((await view(first)).result,null);
 assert.equal((await view(second)).state,'expired');
 for(let i=0;i<6;i++)assert.equal((await f.request('prepare')).status,201);
 assert.equal((await f.request('prepare')).status,409);
 f.tick(3_300_000);
 assert.equal((await f.request('prepare')).status,503);
 await f.worker().scheduled(cron,f.env);
 assert.equal(f.db().prepare("SELECT count(*) AS n FROM agent_stage_jobs WHERE state='completed'").get().n,0);
});

test('read-only evidence mode serves only its owner verified completed receipts and never writes',async t=>{
 const f=fixture(t);
 const finished=await (await f.request('prepare')).json();
 assert.equal((await f.request('approve',review(finished))).status,200);
 await f.worker().scheduled(cron,f.env);
 const pending=await (await f.request('prepare')).json();
 const before=f.db().prepare("SELECT state,id,result FROM agent_stage_jobs ORDER BY id").all();
 f.env.STAGING_PHASE='admission';
 assert.deepEqual(await (await f.request('list')).json(),{executionEnabled:false,jobs:[]});
 f.env.STAGING_PHASE='evidence';
 assert.equal((await f.request('list')).status,503);
 delete f.env.STAGING_EXPIRES_AT;
 const ownerList=await (await f.request('list')).json();
 assert.deepEqual(ownerList,{executionEnabled:false,receiptsReadOnly:true,jobs:[{id:finished.id}]});
 assert.deepEqual((await (await f.request('list',{},actor(neighbor))).json()).jobs,[]);
 assert.equal((await f.request('inspect',{id:finished.id},actor(neighbor))).status,404);
 assert.equal((await f.request('inspect',{id:pending.id})).status,404);
 assert.equal((await f.request('list',{},{})).status,403);
 const receipt=await (await f.request('inspect',{id:finished.id})).json();
 assert.equal(receipt.state,'completed');
 assert.equal(receipt.approvalCommand,undefined);
 assert.deepEqual(receipt.result.tasks.map(task=>task.receipt.output.sum),[45,45]);
 assert.equal((await f.request('prepare')).status,503);
 assert.equal((await f.request('approve',review(pending))).status,503);
 assert.equal((await f.request('cancel',{id:pending.id})).status,503);
 f.tick(360_000);await f.worker().scheduled(cron,f.env);
 assert.deepEqual(f.db().prepare("SELECT state,id,result FROM agent_stage_jobs ORDER BY id").all(),before);
 f.db().prepare("UPDATE agent_stage_jobs SET result='{}' WHERE id=?").run(finished.id);
 assert.equal((await f.request('inspect',{id:finished.id})).status,503);
});

test('hosted totals mission binds input and expected count to approval and verifies mismatch after restart',async t=>{
 const f=fixture(t);
 const old=await (await f.request('prepare')).json();
 assert.equal((await f.request('approve',review(old))).status,200);
 await f.worker().scheduled(cron,f.env);
 const oldReceipt=await (await f.request('inspect',{id:old.id})).json();
 const input={values:[120,-35,40],expected:130};
 // A missing migration cannot silently submit as the legacy sample.
 assert.equal((await f.request('prepare',input)).status,503);
 f.db().exec(readFileSync(new URL('../staging/002-reconcile-totals.sql',import.meta.url),'utf8'));
 assert.deepEqual(await (await f.request('inspect',{id:old.id})).json(),oldReceipt);
 const invalid=[{values:[],expected:0},{values:Array(25).fill(1),expected:25},{values:[1.5],expected:1},
  {values:[1_000_001],expected:1},{values:[1],expected:24_000_001},{values:['1'],expected:1},
  {values:[1],expected:1,tool:'text.stats'}];
 for(const bad of invalid)assert.equal((await f.request('prepare',bad)).status,400);
 const job=await (await f.request('prepare',input)).json();
 assert.deepEqual(job.manifest.graph.tasks.map(x=>[x.id,x.input,x.dependsOn]),[
  ['total',{values:input.values},[]],['reconcile',{expected:input.expected},['total']]
 ]);
 assert.equal((await f.request('approve',review(job),actor(neighbor))).status,404);
 assert.equal((await f.request('cancel',{id:job.id},actor(neighbor))).status,404);
 assert.deepEqual((await (await f.request('list',{},actor(neighbor))).json()).jobs,[]);
 const altered=f.db().prepare('UPDATE agent_stage_jobs SET totals_input=? WHERE id=?');
 altered.run(JSON.stringify({...input,expected:125}),job.id);
 assert.equal((await f.request('approve',review(job))).status,503);
 altered.run(JSON.stringify(input),job.id);
 assert.equal((await f.request('approve',{...review(job),confirmation:'APPROVE'})).status,403);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'awaiting_review');
 assert.equal((await f.request('approve',review(job))).status,200);
 assert.equal((await f.request('approve',review(job))).status,409);
 await Promise.all([f.worker().scheduled(cron,f.env),f.worker().scheduled(cron,f.env)]);
 f.reopen();
 const after=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(after.state,'completed');
 assert.equal(after.result.externalActions,false);
 assert.deepEqual(after.result.tasks.map(x=>[x.state,x.receipt.output]),[
  ['verified',{sum:125}],['verified',{actual:125,expected:130,difference:-5,matches:false}]
 ]);
 const matching=await (await f.request('prepare',{...input,expected:125})).json();
 assert.equal((await f.request('approve',review(matching))).status,200);
 await f.worker().scheduled(cron,f.env);
 const matchResult=await (await f.request('inspect',{id:matching.id})).json();
 assert.equal(matchResult.result.tasks[1].receipt.output.matches,true);
 f.env.STAGING_PHASE='evidence';delete f.env.STAGING_EXPIRES_AT;
 assert.deepEqual(await (await f.request('inspect',{id:job.id})).json(),after);
 assert.equal((await f.request('inspect',{id:job.id},actor(neighbor))).status,404);
 assert.equal((await f.request('prepare',input)).status,503);
});

test('text mission is bounded, approval-bound, owner-isolated and independently rechecked after reopen',async t=>{
 const f=fixture(t);
 const legacy=await (await f.request('prepare')).json();
 assert.equal((await f.request('approve',review(legacy))).status,200);
 await f.worker().scheduled(cron,f.env);
 const original=await (await f.request('inspect',{id:legacy.id})).json();
 const input={text:'alpha beta\ngamma',expectedWords:4};
 f.db().exec(readFileSync(new URL('../staging/002-reconcile-totals.sql',import.meta.url),'utf8'));
 assert.equal((await f.request('prepare',input)).status,503);
 f.db().exec(readFileSync(new URL('../staging/003-text-analysis.sql',import.meta.url),'utf8'));
 assert.deepEqual(await (await f.request('inspect',{id:legacy.id})).json(),original);
 for(const bad of [{text:'',expectedWords:0},{text:'   ',expectedWords:0},{text:'x'.repeat(241),expectedWords:1},{text:'\u00e9',expectedWords:1},{text:'ok',expectedWords:-1},{text:'ok',expectedWords:241},{text:'ok',expectedWords:1,tool:'shell'}])
  assert.equal((await f.request('prepare',bad)).status,400);
 const r=await f.request('prepare',input);assert.equal(r.status,201);
 const job=await r.json();
 assert.equal(job.manifest.schema,'eternyx-stage-text-v1');
 assert.deepEqual(job.manifest.graph.tasks.map(x=>x.tool),['text.stats','text.compare-words']);
 assert.equal((await f.request('approve',review(job),actor(neighbor))).status,404);
 assert.equal((await f.request('approve',{...review(job),confirmation:'APPROVE'})).status,403);
 const update=f.db().prepare('UPDATE agent_stage_jobs SET text_input=? WHERE id=?');
 update.run(JSON.stringify({...input,expectedWords:3}),job.id);
 assert.equal((await f.request('approve',review(job))).status,503);
 update.run(JSON.stringify(input),job.id);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'awaiting_review');
 assert.equal((await f.request('approve',review(job))).status,200);
 assert.equal((await f.request('approve',review(job))).status,409);
 await Promise.all([f.worker().scheduled(cron,f.env),f.worker().scheduled(cron,f.env)]);
 f.reopen();
 const done=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(done.state,'completed');
 assert.equal(done.result.externalActions,false);
 assert.deepEqual(done.result.tasks.map(x=>x.receipt.output),[{characters:16,words:3,lines:2},{actual:3,expected:4,difference:-1,matches:false}]);
 const totals=await (await f.request('prepare',{values:[1,2],expected:3})).json();
 assert.equal((await f.request('approve',review(totals))).status,200);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:totals.id})).json()).result.tasks[1].receipt.output.matches,true);
 f.env.STAGING_PHASE='evidence';delete f.env.STAGING_EXPIRES_AT;
 assert.deepEqual(await (await f.request('inspect',{id:job.id})).json(),done);
 assert.equal((await f.request('inspect',{id:job.id},actor(neighbor))).status,404);
 assert.equal((await f.request('prepare',input)).status,503);
 f.db().prepare("UPDATE agent_stage_jobs SET result='{}' WHERE id=?").run(job.id);
 assert.equal((await f.request('inspect',{id:job.id})).status,503);
});

test('unified mission joins two tool chains in one approval and verifies the dependent summary after reopening',async t=>{
 const f=fixture(t);
 for(const name of ['002-reconcile-totals.sql','003-text-analysis.sql'])f.db().exec(readFileSync(new URL('../staging/'+name,import.meta.url),'utf8'));
 const input={values:[120,-35,40],expected:130,text:'alpha beta gamma',expectedWords:3};
 assert.equal((await f.request('prepare',input)).status,503);
 f.db().exec(readFileSync(new URL('../staging/004-combined-mission.sql',import.meta.url),'utf8'));
 for(const bad of [{...input,tool:'shell'},{...input,values:[1.2]},{...input,text:''},{...input,expectedWords:241}])
  assert.equal((await f.request('prepare',bad)).status,400);
 const prepared=await f.request('prepare',input);assert.equal(prepared.status,201);
 const job=await prepared.json();
 assert.equal(job.manifest.schema,'eternyx-stage-combined-v1');
 assert.deepEqual(job.manifest.graph.tasks.map(x=>[x.id,x.dependsOn]),[
  ['total',[]],['stats',[]],['reconcile',['total']],['check-words',['stats']],['summary',['reconcile','check-words']]
 ]);
 assert.equal((await f.request('approve',review(job),actor(neighbor))).status,404);
 const update=f.db().prepare('UPDATE agent_stage_jobs SET combined_input=? WHERE id=?');
 update.run(JSON.stringify({...input,expected:125}),job.id);
 assert.equal((await f.request('approve',review(job))).status,503);
 update.run(JSON.stringify(input),job.id);
 assert.equal((await f.request('approve',{...review(job),confirmation:'APPROVE'})).status,403);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'awaiting_review');
 assert.equal((await f.request('approve',review(job))).status,200);
 assert.equal((await f.request('approve',review(job))).status,409);
 await Promise.all([f.worker().scheduled(cron,f.env),f.worker().scheduled(cron,f.env)]);
 f.reopen();
 const done=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(done.state,'completed');assert.equal(done.result.externalActions,false);
 assert.deepEqual(done.result.tasks.map(x=>x.receipt.output),[
  {sum:125},{characters:16,words:3,lines:1},{actual:125,expected:130,difference:-5,matches:false},
  {actual:3,expected:3,difference:0,matches:true},{checks:[{id:'reconcile',matches:false},{id:'check-words',matches:true}],allMatch:false}
 ]);
 const dependencies=done.result.tasks.slice(2,4).map(t=>({id:t.id,outputHash:t.receipt.outputHash}));
 const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify({dependencies})))),b=>b.toString(16).padStart(2,'0')).join('');
 assert.equal(done.result.tasks[4].receipt.inputHash,hash);
 const matching=await (await f.request('prepare',{...input,expected:125})).json();
 assert.equal((await f.request('approve',review(matching))).status,200);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:matching.id})).json()).result.tasks[4].receipt.output.allMatch,true);
 f.env.STAGING_PHASE='evidence';delete f.env.STAGING_EXPIRES_AT;
 assert.deepEqual(await (await f.request('inspect',{id:job.id})).json(),done);
 assert.equal((await f.request('inspect',{id:job.id},actor(neighbor))).status,404);
 assert.equal((await f.request('prepare',input)).status,503);
 const tampered=structuredClone(done.result);tampered.tasks[4].receipt.output.allMatch=true;
 f.db().prepare('UPDATE agent_stage_jobs SET result=? WHERE id=?').run(JSON.stringify(tampered),job.id);
 assert.equal((await f.request('inspect',{id:job.id})).status,503);
});

test('offline verifier checks exported sample and totals against independent approval evidence',async t=>{
 const f=fixture(t);
 f.db().exec(readFileSync(new URL('../staging/002-reconcile-totals.sql',import.meta.url),'utf8'));
 for(const input of [{},{values:[120,-35,40],expected:130},{values:[-3,1],expected:-2}]){
  const reviewJob=await (await f.request('prepare',input)).json();
  await f.request('approve',review(reviewJob));
  await f.worker().scheduled(cron,f.env);
  const job=await (await f.request('inspect',{id:reviewJob.id})).json();
  const verify=x=>verifyStagingReceipt(JSON.stringify(x),reviewJob.id,reviewJob.reviewHash);
  const report=verify(job);
  assert.equal(report.verifiedTasks,2);
  assert.deepEqual(report.output,job.result.tasks[1].receipt.output);
  assert.throws(()=>verify(reviewJob));
  assert.throws(()=>verifyStagingReceipt(JSON.stringify(job),reviewJob.id,'f'.repeat(64)));
  assert.throws(()=>verifyStagingReceipt(JSON.stringify(job),neighbor,reviewJob.reviewHash));
  const changed=structuredClone(job);
  const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
  const receipt=changed.result.tasks[0].receipt;
  receipt.output.sum++;receipt.outputHash=sha(receipt.output);
  delete changed.result.resultHash;changed.result.resultHash=sha(changed.result);
  assert.throws(()=>verify(changed));
  const cli=spawnSync(process.execPath,['src/staging-receipt-cli.mjs',reviewJob.id,reviewJob.reviewHash],{input:JSON.stringify(job),encoding:'utf8'});
  assert.equal(cli.status,0,cli.stderr);assert.deepEqual(JSON.parse(cli.stdout),report);
 }
});

test('custom graph admits only typed backward dependencies and binds arbitrary task IDs to actual upstream receipts',async t=>{
 const f=fixture(t);
 for(const name of ['002-reconcile-totals.sql','003-text-analysis.sql','004-combined-mission.sql'])f.db().exec(readFileSync(new URL('../staging/'+name,import.meta.url),'utf8'));
 const input={objective:'Check two independent totals',tasks:[
  {id:'alpha',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},
  {id:'beta',tool:'math.sum',input:{values:[4,5]},dependsOn:[]},
  {id:'verify-beta',tool:'math.compare-total',input:{expected:9},dependsOn:['beta']},
  {id:'verify-alpha',tool:'math.compare-total',input:{expected:6},dependsOn:['alpha']},
  {id:'report',tool:'mission.summarize-checks',input:{},dependsOn:['verify-beta','verify-alpha']}
 ]};
 assert.equal((await f.request('prepare',input)).status,503);
 f.db().exec(readFileSync(new URL('../staging/005-composed-mission.sql',import.meta.url),'utf8'));
 for(const change of [
  x=>x.tasks[0].dependsOn=['beta'],x=>x.tasks[1].id='alpha',
  x=>x.tasks[2].dependsOn=['missing'],x=>x.tasks[2].dependsOn=['beta','beta'],
  x=>x.tasks[2].tool='shell',x=>x.tasks[2].tool='text.compare-words',
  x=>x.tasks[4].dependsOn=['alpha'],x=>x.tasks[0].input.extra=true,
  x=>x.tasks.push(...x.tasks.slice(0,2)),x=>x.objective=''
 ]){
  const bad=structuredClone(input);change(bad);
  assert.equal((await f.request('prepare',bad)).status,400);
 }
 const prepared=await f.request('prepare',input);assert.equal(prepared.status,201);
 const job=await prepared.json();assert.deepEqual(job.manifest.graph,input);
 assert.equal((await f.request('approve',review(job),actor(neighbor))).status,404);
 const update=f.db().prepare('UPDATE agent_stage_jobs SET composed_input=? WHERE id=?');
 const changed=structuredClone(input);changed.tasks[2].input.expected=8;
 update.run(JSON.stringify(changed),job.id);assert.equal((await f.request('approve',review(job))).status,503);
 update.run(JSON.stringify(input),job.id);
 assert.equal((await f.request('approve',review(job))).status,200);
 assert.equal((await f.request('approve',review(job))).status,409);
 await f.worker().scheduled(cron,f.env);f.reopen();
 const done=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(done.state,'completed');
 assert.deepEqual(done.result.tasks.map(x=>x.receipt.output),[
  {sum:5},{sum:9},{actual:9,expected:9,difference:0,matches:true},
  {actual:5,expected:6,difference:-1,matches:false},{checks:[{id:'verify-beta',matches:true},{id:'verify-alpha',matches:false}],allMatch:false}
 ]);
 const expectedHash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify({expected:9,dependency:done.result.tasks[1].receipt.outputHash})))),b=>b.toString(16).padStart(2,'0')).join('');
 assert.equal(done.result.tasks[2].receipt.inputHash,expectedHash);
 f.env.STAGING_PHASE='evidence';delete f.env.STAGING_EXPIRES_AT;
 assert.deepEqual(await (await f.request('inspect',{id:job.id})).json(),done);
 assert.equal((await f.request('inspect',{id:job.id},actor(neighbor))).status,404);
 assert.equal((await f.request('prepare',input)).status,503);
});

test('offline verification covers text, combined and composed receipts with independent approval evidence',async t=>{
 const f=fixture(t);
 for(const name of ['002-reconcile-totals.sql','003-text-analysis.sql','004-combined-mission.sql','005-composed-mission.sql'])f.db().exec(readFileSync(new URL('../staging/'+name,import.meta.url),'utf8'));
 const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
 const inputs=[{text:'a b\r\nc\td',expectedWords:4},{values:[1,2],expected:4,text:'a b',expectedWords:2},
 {objective:'Two sums and comparison',tasks:[
 {id:'one',tool:'math.sum',input:{values:[3]},dependsOn:[]},{id:'two',tool:'math.sum',input:{values:[4]},dependsOn:[]},
 {id:'check-two',tool:'math.compare-total',input:{expected:4},dependsOn:['two']},
 {id:'report',tool:'mission.summarize-checks',input:{},dependsOn:['check-two']}]}
 ];
 for(const input of inputs){
  const prep=await f.request('prepare',input);assert.equal(prep.status,201);
  const job=await prep.json();assert.equal((await f.request('approve',review(job))).status,200);
  await f.worker().scheduled(cron,f.env);
  const done=await (await f.request('inspect',{id:job.id})).json();
  const verify=x=>verifyStagingReceipt(JSON.stringify(x),job.id,job.reviewHash);
  assert.equal(verify(done).verifiedTasks,done.result.tasks.length);
  assert.deepEqual(verify(done).output,done.result.tasks.at(-1).receipt.output);
  const forged=structuredClone(done);forged.result.tasks.at(-1).receipt.output={matches:true};
  forged.result.tasks.at(-1).receipt.outputHash=sha(forged.result.tasks.at(-1).receipt.output);
  delete forged.result.resultHash;forged.result.resultHash=sha(forged.result);
  assert.throws(()=>verify(forged));
  const cli=spawnSync(process.execPath,['src/staging-receipt-cli.mjs',job.id,job.reviewHash],{input:JSON.stringify(done),encoding:'utf8'});
  assert.equal(cli.status,0,cli.stderr);
 }
});

test('objective compiler previews four bounded intents, joins checks, rejects unsupported or oversized plans, and never dispatches',async t=>{
 const f=fixture(t);
 const preview=async objective=>(await f.request('plan',{objective})).json();
 const baseline=f.db().prepare('SELECT count(*) AS n FROM agent_stage_jobs').get().n;
 for(const [objective,tools] of [
  ['Sum 12, -5, 8',['math.sum']],
  ['Verify total 12, -5, 8 equals 15',['math.sum','math.compare-total']],
  ['Count words in "alpha beta; gamma"',['text.stats']],
  ['Verify word count of "alpha beta" equals 2',['text.stats','text.compare-words']],
  ['Verify total 1, 2 equals 3; verify word count of "alpha beta" equals 2',['math.sum','math.compare-total','text.stats','text.compare-words','mission.summarize-checks']]
 ]){
  const plan=await preview(objective);
  assert.equal(plan.supported,true,objective);
  assert.deepEqual(plan.graph.tasks.map(x=>x.tool),tools);
  assert.equal(plan.requiresApproval,true);
  assert.equal(plan.limits.modelCalls,0);assert.equal(plan.limits.externalActions,false);
  assert.ok(plan.limits.graphBytes<=1024);
  assert.deepEqual(await preview(objective),plan);
 }
 for(const objective of ['Run shell command','Sum 1, 2 then send email','Sum 1.5, 2','Sum 1000001','Verify total 1 equals 24000001','Count words in "  "','Count words in "unclosed','Sum 1; Sum 2; Sum 3','Sum 1;','Verify word count of "a" equals 241','x'.repeat(601)]){
  assert.equal((await preview(objective)).supported,false,objective);
 }
 assert.equal((await f.request('plan',{objective:'Sum 1',extra:true})).status,400);
 assert.equal((await f.request('plan',{objective:'Sum 1'},{})).status,403);
 await f.worker().scheduled(cron,f.env);
 assert.equal(f.db().prepare('SELECT count(*) AS n FROM agent_stage_jobs').get().n,baseline);
 const graph=(await preview('Verify total 1, 2 equals 4; verify word count of "alpha beta" equals 2')).graph;
 for(const name of ['002-reconcile-totals.sql','003-text-analysis.sql','004-combined-mission.sql','005-composed-mission.sql'])f.db().exec(readFileSync(new URL('../staging/'+name,import.meta.url),'utf8'));
 const response=await f.request('prepare',graph);assert.equal(response.status,201);
 const job=await response.json();assert.deepEqual(job.manifest.graph,graph);
 assert.equal((await f.request('approve',review(job),actor(neighbor))).status,404);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'awaiting_review');
 assert.equal((await f.request('approve',{...review(job),confirmation:'APPROVE'})).status,403);
 assert.equal((await f.request('approve',review(job))).status,200);
 await f.worker().scheduled(cron,f.env);f.reopen();
 const done=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(done.state,'completed');
 assert.equal(done.result.tasks.at(-1).receipt.output.allMatch,false);
 assert.equal(verifyStagingReceipt(JSON.stringify(done),job.id,job.reviewHash).verifiedTasks,5);
 f.env.STAGING_PHASE='admission';
 assert.equal((await f.request('plan',{objective:'Sum 1'})).status,503);
 f.env.STAGING_PHASE='evidence';delete f.env.STAGING_EXPIRES_AT;
 assert.equal((await f.request('plan',{objective:'Sum 1'})).status,503);
});

const installCheckpoints=f=>{
 for(const name of ['002-reconcile-totals.sql','003-text-analysis.sql','004-combined-mission.sql','005-composed-mission.sql','006-durable-checkpoints.sql'])f.db().exec(readFileSync(new URL('../staging/'+name,import.meta.url),'utf8'));
 f.env.STAGING_CHECKPOINTS='1';
};
const checkpointInput={values:[1,2],expected:3,text:'alpha beta',expectedWords:2};
async function approvedCheckpoint(f){
 const r=await f.request('prepare',checkpointInput);assert.equal(r.status,201);
 const job=await r.json();assert.equal((await f.request('approve',review(job))).status,200);return job;
}
test('checkpoint mode persists bounded progress, resumes after process reopen, and preserves the original offline receipt',async t=>{
 const f=fixture(t);installCheckpoints(f);
 const job=await approvedCheckpoint(f);
 const inspect=async()=>(await f.request('inspect',{id:job.id})).json();
 await f.worker().scheduled(cron,f.env);
 let view=await inspect();assert.equal(view.state,'running');assert.equal(view.progress.completed,2);assert.equal(view.progress.total,5);
 assert.equal((await f.request('inspect',{id:job.id},actor(neighbor))).status,404);
 f.reopen();assert.deepEqual(await inspect(),view);
 f.tick(60000);await f.worker().scheduled(cron,f.env);
 assert.equal((await inspect()).progress.completed,4);
 f.tick(60000);await f.worker().scheduled(cron,f.env);
 view=await inspect();assert.equal(view.state,'completed');
 assert.equal(view.result.tasks.length,5);assert.equal(view.progress,undefined);
 assert.equal(verifyStagingReceipt(JSON.stringify(view),job.id,job.reviewHash).verifiedTasks,5);
 assert.equal(f.db().prepare('SELECT checkpoint FROM agent_stage_jobs WHERE id=?').get(job.id).checkpoint,null);
 await f.worker().scheduled(cron,f.env);assert.deepEqual(await inspect(),view);
});
test('checkpoint cancellation, corrupt prefix, expiry, concurrency and disabled mode fail closed',async t=>{
 const f=fixture(t);installCheckpoints(f);
 const first=await approvedCheckpoint(f);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await f.request('cancel',{id:first.id},actor(neighbor))).status,404);
 assert.equal((await f.request('cancel',{id:first.id})).status,200);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:first.id})).json()).state,'cancelled');
 const corrupt=await approvedCheckpoint(f);await f.worker().scheduled(cron,f.env);
 f.db().prepare("UPDATE agent_stage_jobs SET checkpoint='[{}]' WHERE id=?").run(corrupt.id);
 assert.equal((await f.request('inspect',{id:corrupt.id})).status,503);
 await f.worker().scheduled(cron,f.env);
 assert.equal(f.db().prepare('SELECT state FROM agent_stage_jobs WHERE id=?').get(corrupt.id).state,'interrupted');
 const expired=await approvedCheckpoint(f);await f.worker().scheduled(cron,f.env);
 f.tick(300000);await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:expired.id})).json()).state,'interrupted');
 const parallel=await approvedCheckpoint(f);
 await Promise.all([f.worker().scheduled(cron,f.env),f.worker().scheduled(cron,f.env)]);
 for(let i=0;i<3;i++)await f.worker().scheduled(cron,f.env);
 const done=await (await f.request('inspect',{id:parallel.id})).json();
 assert.equal(done.state,'completed');assert.equal(new Set(done.result.tasks.map(x=>x.id)).size,5);
 const locked=await approvedCheckpoint(f);
 f.env.STAGING_CHECKPOINTS='invalid';await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:locked.id})).json()).state,'approved');
 f.env.STAGING_CHECKPOINTS='1';f.env.STAGING_PHASE='evidence';delete f.env.STAGING_EXPIRES_AT;
 const before=f.db().prepare('SELECT * FROM agent_stage_jobs ORDER BY id').all();
 await f.worker().scheduled(cron,f.env);
 assert.deepEqual(f.db().prepare('SELECT * FROM agent_stage_jobs ORDER BY id').all(),before);
});
test('checkpoint flag with absent migration fails before any job mutation',async t=>{
 const f=fixture(t);
 const job=await (await f.request('prepare')).json();await f.request('approve',review(job));
 f.env.STAGING_CHECKPOINTS='1';
 await assert.rejects(()=>f.worker().scheduled(cron,f.env));
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'approved');
});

test('ready waves are bounded, dependency gated, contiguous and deterministically ordered',()=>{
 const graph={tasks:[
  {id:'a',dependsOn:[]},{id:'b',dependsOn:[]},{id:'c',dependsOn:['a']},{id:'d',dependsOn:['b']},{id:'e',dependsOn:['c','d']}
 ]};
 const ids=x=>x.map(t=>t.id);
 assert.deepEqual(ids(selectReadyWave(graph,[])),['a','b']);
 assert.deepEqual(ids(selectReadyWave(graph,[],1)),['a']);
 assert.deepEqual(ids(selectReadyWave(graph,graph.tasks.slice(0,2))),['c','d']);
 assert.deepEqual(ids(selectReadyWave(graph,graph.tasks.slice(0,4))),['e']);
 assert.deepEqual(ids(selectReadyWave(graph,graph.tasks)),[]);
 const mixed={tasks:[{id:'a',dependsOn:[]},{id:'b',dependsOn:['a']},{id:'c',dependsOn:[]}]};
 assert.deepEqual(ids(selectReadyWave(mixed,[])),['a']);
 assert.deepEqual(ids(selectReadyWave(mixed,mixed.tasks.slice(0,1))),['b','c']);
 assert.throws(()=>selectReadyWave(graph,[],3));
});
test('opt-in concurrent cohorts survive restart, preserve receipt order and offline verification',async t=>{
 const f=fixture(t);installCheckpoints(f);f.env.STAGING_PARALLEL='1';
 const job=await approvedCheckpoint(f),inspect=async()=>(await f.request('inspect',{id:job.id})).json();
 await f.worker().scheduled(cron,f.env);
 let view=await inspect();
 assert.equal(view.progress.mode,'concurrent');assert.equal(view.progress.concurrencyLimit,2);
 assert.equal(view.progress.completed,2);assert.deepEqual(view.progress.nextWave,['reconcile','check-words']);
 assert.equal((await f.request('inspect',{id:job.id},actor(neighbor))).status,404);
 f.reopen();await f.worker().scheduled(cron,f.env);
 view=await inspect();assert.equal(view.progress.completed,4);assert.deepEqual(view.progress.nextWave,['summary']);
 await Promise.all([f.worker().scheduled(cron,f.env),f.worker().scheduled(cron,f.env)]);
 view=await inspect();assert.equal(view.state,'completed');
 assert.deepEqual(view.result.tasks.map(x=>x.id),['total','stats','reconcile','check-words','summary']);
 assert.equal(verifyStagingReceipt(JSON.stringify(view),job.id,job.reviewHash).verifiedTasks,5);
 assert.equal(f.db().prepare('SELECT checkpoint FROM agent_stage_jobs WHERE id=?').get(job.id).checkpoint,null);
});
test('dependent chain falls back to serial and concurrent mode fails closed without both gates',async t=>{
 const f=fixture(t);installCheckpoints(f);f.env.STAGING_PARALLEL='1';
 const plan=(await (await f.request('plan',{objective:'Verify total 1, 2 equals 3; verify word count of "alpha beta" equals 2'})).json()).graph;
 const prepared=await f.request('prepare',plan);assert.equal(prepared.status,201);
 const job=await prepared.json();assert.equal((await f.request('approve',review(job))).status,200);
 delete f.env.STAGING_CHECKPOINTS;
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'approved');
 f.env.STAGING_CHECKPOINTS='1';f.env.STAGING_PARALLEL='invalid';
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'approved');
 f.env.STAGING_PARALLEL='1';await f.worker().scheduled(cron,f.env);
 let view=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(view.progress.completed,2);assert.deepEqual(view.progress.nextWave,['stats-2']);
 f.env.STAGING_PARALLEL='invalid';await f.worker().scheduled(cron,f.env);
 view=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(view.progress.mode,'locked');assert.equal(view.progress.completed,2);assert.equal(view.progress.cancellable,false);
 delete f.env.STAGING_PARALLEL;
 await f.worker().scheduled(cron,f.env);
 view=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(view.progress.mode,'sequential');assert.equal(view.progress.completed,4);
 await f.worker().scheduled(cron,f.env);
 view=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(view.state,'completed');assert.equal(verifyStagingReceipt(JSON.stringify(view),job.id,job.reviewHash).verifiedTasks,5);
});
test('concurrent checkpoint cancellation and corruption retain fail-closed behavior',async t=>{
 const f=fixture(t);installCheckpoints(f);f.env.STAGING_PARALLEL='1';
 const a=await approvedCheckpoint(f);await f.worker().scheduled(cron,f.env);
 assert.equal((await f.request('cancel',{id:a.id},actor(neighbor))).status,404);
 assert.equal((await f.request('cancel',{id:a.id})).status,200);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:a.id})).json()).state,'cancelled');
 const b=await approvedCheckpoint(f);await f.worker().scheduled(cron,f.env);
 f.db().prepare("UPDATE agent_stage_jobs SET checkpoint='[{}]' WHERE id=?").run(b.id);
 await f.worker().scheduled(cron,f.env);
 assert.equal(f.db().prepare('SELECT state FROM agent_stage_jobs WHERE id=?').get(b.id).state,'interrupted');
 const c=await approvedCheckpoint(f);await f.worker().scheduled(cron,f.env);f.tick(300000);
 assert.equal((await f.request('cancel',{id:c.id})).status,409);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:c.id})).json()).state,'interrupted');
});

test('adaptive policy estimates remaining ticks and chooses low-weight concurrent or high-weight serial cohorts',()=>{
 const graph={tasks:[
  {id:'a',tool:'math.sum',input:{values:Array(24).fill(1)},dependsOn:[]},
  {id:'b',tool:'text.stats',input:{text:'x'.repeat(240)},dependsOn:[]},
  {id:'c',tool:'math.compare-total',input:{expected:24},dependsOn:['a']},
  {id:'d',tool:'text.compare-words',input:{expectedWords:1},dependsOn:['b']}
 ]};
 const first=adaptiveDecision(graph,[],2,0,300000);
 assert.deepEqual(first.taskIds,['a']);assert.equal(first.reason,'workload-cap');assert.equal(first.workUnits,4);
 assert.equal(first.estimatedTicks,2);assert.equal(first.estimatedHorizonMs,65000);
 const checks=adaptiveDecision(graph,graph.tasks.slice(0,2),2,0,300000);
 assert.deepEqual(checks.taskIds,['c','d']);assert.equal(checks.workUnits,2);
 assert.equal(adaptiveDecision(graph,[],2,0,5000).reason,'deadline-reserve');
 assert.equal(adaptiveDecision(graph,[],2,0,65000).fitsWindow,false);
});
test('adaptive admission skips a too-long approved graph and keeps owner forecasts private',async t=>{
 const f=fixture(t);installCheckpoints(f);f.env.STAGING_PARALLEL='1';f.env.STAGING_ADAPTIVE='1';
 const longer=await approvedCheckpoint(f);
 const r=await f.request('prepare',{});assert.equal(r.status,201);
 const shorter=await r.json();assert.equal((await f.request('approve',review(shorter))).status,200);
 f.env.STAGING_EXPIRES_AT=String(f.db().prepare('SELECT created_at FROM agent_stage_jobs WHERE id=?').get(longer.id).created_at+60000);
 const before=await (await f.request('inspect',{id:longer.id})).json();
 assert.equal(before.forecast.fitsWindow,false);
 assert.equal((await f.request('inspect',{id:longer.id},actor(neighbor))).status,404);
 await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:longer.id})).json()).state,'approved');
 const done=await (await f.request('inspect',{id:shorter.id})).json();
 assert.equal(done.state,'completed');assert.equal(verifyStagingReceipt(JSON.stringify(done),shorter.id,shorter.reviewHash).verifiedTasks,2);
});
test('adaptive gates, deadline reserve, recovery and mode rollback preserve approved receipts',async t=>{
 const f=fixture(t);installCheckpoints(f);f.env.STAGING_PARALLEL='1';f.env.STAGING_ADAPTIVE='1';
 const job=await approvedCheckpoint(f);
 const inspect=async()=>(await f.request('inspect',{id:job.id})).json();
 delete f.env.STAGING_PARALLEL;
 await f.worker().scheduled(cron,f.env);assert.equal((await inspect()).state,'approved');
 f.env.STAGING_PARALLEL='1';f.env.STAGING_ADAPTIVE='bad';
 await f.worker().scheduled(cron,f.env);assert.equal((await inspect()).state,'approved');
 f.env.STAGING_ADAPTIVE='1';await f.worker().scheduled(cron,f.env);
 let view=await inspect();assert.equal(view.progress.mode,'adaptive');assert.equal(view.progress.completed,2);
 assert.deepEqual(view.progress.decision.taskIds,['reconcile','check-words']);
 f.reopen();f.tick(60000);await f.worker().scheduled(cron,f.env);
 view=await inspect();assert.equal(view.progress.completed,4);
 const saved=f.db().prepare('SELECT checkpoint FROM agent_stage_jobs WHERE id=?').get(job.id).checkpoint;
 f.env.STAGING_EXPIRES_AT=String(f.db().prepare('SELECT claimed_at FROM agent_stage_jobs WHERE id=?').get(job.id).claimed_at+65000);
 view=await inspect();assert.equal(view.progress.decision.reason,'deadline-reserve');
 await f.worker().scheduled(cron,f.env);
 assert.equal(f.db().prepare('SELECT checkpoint FROM agent_stage_jobs WHERE id=?').get(job.id).checkpoint,saved);
 f.env.STAGING_EXPIRES_AT=String(f.db().prepare('SELECT claimed_at FROM agent_stage_jobs WHERE id=?').get(job.id).claimed_at+3600000);
 delete f.env.STAGING_ADAPTIVE;await f.worker().scheduled(cron,f.env);
 view=await inspect();assert.equal(view.state,'completed');
 assert.equal(verifyStagingReceipt(JSON.stringify(view),job.id,job.reviewHash).verifiedTasks,5);
});

test('registry exposes only versioned pure capabilities and returns detached descriptors',()=>{
 const c=capabilityCatalog();
 assert.equal(c.schema,'eternyx-stage-capabilities-v1');
 assert.equal(c.registration,'source-review-only');
 assert.equal(c.requiresApproval,true);
 assert.deepEqual(c.capabilities.map(x=>x.id),['math.sum','text.stats','math.compare-total','text.compare-words','mission.summarize-checks']);
 for(const tool of c.capabilities){
  assert.equal(tool.version,1);assert.equal(tool.deterministic,true);
  assert.ok(Object.values(tool.permissions).every(x=>x===false));
 }
 c.capabilities[0].input.values.maxItems=1000;c.capabilities[2].dependencies.allowed.push('shell');
 assert.equal(capabilityCatalog().capabilities[0].input.values.maxItems,24);
 assert.deepEqual(capabilityCatalog().capabilities[2].dependencies.allowed,['math.sum']);
});
test('registry preflight enforces strict input and dependency contracts without executing tools',()=>{
 const graph={objective:'Check totals',tasks:[
  {id:'sum',tool:'math.sum',input:{values:[1,2]},dependsOn:[]},
  {id:'check',tool:'math.compare-total',input:{expected:3},dependsOn:['sum']}
 ]};
 const result=preflightCapabilityGraph(graph);
 assert.equal(result.valid,true);assert.equal(result.totalWorkUnits,3);assert.equal(result.requiresApproval,true);
 for(const modify of [
  g=>g.tasks[0].tool='__proto__',g=>g.tasks[0].tool='constructor',
  g=>g.tasks[0].input.values=Array(25).fill(1),g=>g.tasks[0].input.extra=true,
  g=>g.tasks[1].dependsOn=[],g=>g.tasks[1].tool='text.compare-words',
  g=>g.tasks[1].input.expected=24000001,g=>g.tasks[1].dependsOn=['check'],
  g=>g.tasks[1]={id:'check',tool:'math.sum',input:{values:[1]},dependsOn:['sum']}
 ]){
  const invalid=structuredClone(graph);modify(invalid);
  assert.equal(preflightCapabilityGraph(invalid).valid,false);
 }
 assert.equal(preflightCapabilityGraph(null).valid,false);
});
test('authenticated discovery and preflight are non-writing and do not replace approval or offline verification',async t=>{
 const f=fixture(t);installCheckpoints(f);
 const graph={objective:'Registry check',tasks:[
  {id:'stats',tool:'text.stats',input:{text:'one two'},dependsOn:[]},
  {id:'words',tool:'text.compare-words',input:{expectedWords:2},dependsOn:['stats']},
  {id:'summary',tool:'mission.summarize-checks',input:{},dependsOn:['words']}
 ]};
 const before=f.db().prepare('SELECT count(*) AS n FROM agent_stage_jobs').get().n;
 assert.equal((await f.request('capabilities',{},{})).status,403);
 assert.equal((await f.request('capabilities',{extra:true})).status,400);
 assert.equal((await f.request('preflight',{graph},actor(owner),{Origin:'https://example.net'})).status,403);
 assert.deepEqual(await (await f.request('capabilities')).json(),capabilityCatalog());
 const response=await f.request('preflight',{graph});assert.equal(response.status,200);
 assert.deepEqual(await response.json(),preflightCapabilityGraph(graph));
 assert.equal(f.db().prepare('SELECT count(*) AS n FROM agent_stage_jobs').get().n,before);
 const p=await f.request('prepare',graph);assert.equal(p.status,201);
 const job=await p.json();await f.worker().scheduled(cron,f.env);
 assert.equal((await (await f.request('inspect',{id:job.id})).json()).state,'awaiting_review');
 assert.equal((await f.request('approve',review(job))).status,200);
 await f.worker().scheduled(cron,f.env);await f.worker().scheduled(cron,f.env);
 const done=await (await f.request('inspect',{id:job.id})).json();
 assert.equal(done.state,'completed');assert.equal(done.result.tasks.at(-1).receipt.output.allMatch,true);
 assert.equal(verifyStagingReceipt(JSON.stringify(done),job.id,job.reviewHash).verifiedTasks,3);
 f.env.STAGING_PHASE='admission';
 assert.equal((await f.request('capabilities')).status,503);
 f.env.STAGING_PHASE='evidence';delete f.env.STAGING_EXPIRES_AT;
 assert.equal((await f.request('preflight',{graph})).status,503);
});
