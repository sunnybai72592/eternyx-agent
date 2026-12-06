import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {startLocalWeb} from '../src/local-web.mjs';
import {launchTestDriver,startTestBrowser} from './helpers/browser-driver.mjs';

const pathFixture=t=>{
 const dir=mkdtempSync(join(tmpdir(),'mission-demo-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return join(dir,'queue.sqlite');
};
const cli=fileURLToPath(new URL('../src/runtime-cli.mjs',import.meta.url));
const env=(path,demo='1')=>({...process.env,ETERNYX_MISSION_DEMO:demo,ETERNYX_RUNTIME_QUEUE_PATH:path});
const call=async(path,args,demo='1')=>{
 const {stdout}=await promisify(execFile)(process.execPath,[cli,...args],{env:env(path,demo),timeout:10000});
 return JSON.parse(stdout);
};
async function client(web){
 const session=await (await fetch(web.origin+'/api/session')).json();
 const post=(action,body={},headers={})=>fetch(web.origin+'/api/mission-demo/'+action,{
  method:'POST',headers:{'Content-Type':'application/json','Origin':web.origin,'X-Eternyx-Token':session.token,...headers},body:JSON.stringify(body)
 });
 return {session,post};
}
const approval=job=>({id:job.id,reviewHash:job.reviewHash,confirmation:'APPROVE '+job.reviewHash});
function assertReceipts(job,id){
 assert.equal(job.id,id);assert.equal(job.state,'completed');
 assert.equal(job.result.runId,id);assert.equal(job.result.externalActions,false);
 assert.deepEqual(job.result.tasks.map(x=>[x.id,x.state,x.receipt.output.sum]),[['total','verified',45],['check','verified',45]]);
}
test('background demo is opt-in, loopback-token protected and scoped to the exact built-in sample',async t=>{
 const path=pathFixture(t),off=await startLocalWeb({port:0});
 t.after(()=>off.close());
 const disabled=await client(off);
 assert.equal(disabled.session.missionDemoEnabled,false);
 assert.equal((await disabled.post('prepare')).status,404);
 await assert.rejects(startLocalWeb({port:0,missionDemoPath:'relative.sqlite'}),/INVALID_RUNTIME_QUEUE_PATH/);
 let web=await startLocalWeb({port:0,missionDemoPath:path});
 t.after(()=>web?.close());
 const {session,post}=await client(web);
 assert.equal(session.missionDemoEnabled,true);
 assert.equal((await post('prepare',{}, {Origin:'https://example.net'})).status,403);
 assert.equal((await post('prepare',{}, {'X-Eternyx-Token':'invalid'})).status,403);
 assert.equal((await post('prepare',{graph:{tasks:[]}})).status,400);
 assert.equal((await post('dispatch')).status,404);
 const pending=await (await post('prepare')).json();
 assert.equal(pending.manifest.scope.tenant,'local-mission-demo');
 assert.equal(pending.state,'awaiting_review');
 assert.equal(pending.result,null);
 assert.deepEqual(pending.manifest.graph.tasks[1].dependsOn,['total']);
 assert.deepEqual(await call(path,['run','--once']),{state:'idle'});
 assert.equal((await post('approve',{...approval(pending),confirmation:'APPROVE 000'})).status,403);
 assert.deepEqual(await call(path,['run','--once']),{state:'idle'});
 await assert.rejects(call(path,['approve',pending.id]),/MISSION_DEMO_REQUIRES_WEB/);
 const regular=await call(path,['submit',fileURLToPath(new URL('../examples/runtime-graph.json',import.meta.url))],'0');
 assert.deepEqual((await (await post('list')).json()).jobs.map(j=>j.id),[pending.id]);
 for(const action of ['inspect','approve','cancel'])assert.equal((await post(action,action==='approve'?approval(regular):{id:regular.id})).status,404);
 const other=await (await post('prepare')).json();
 // The newest run is named exactly, even when both runs share a clock tick.
 const listed=await (await post('list')).json();
 assert.deepEqual(listed.jobs.map(j=>j.id),[other.id,pending.id]);
 assert.equal(listed.latestId,other.id);
 assert.deepEqual(listed.jobs.map(j=>j.state),['awaiting_review','awaiting_review']);
 assert.equal((await post('approve',{...approval(pending),id:other.id})).status,403);
 const stopped=await (await post('cancel',{id:other.id})).json();
 assert.equal(stopped.state,'cancelled');
 assert.equal((await post('approve',approval(other))).status,409);
 const approved=await (await post('approve',approval(pending))).json();
 assert.equal(approved.state,'approved');assert.equal(approved.result,null);
 assert.equal((await post('approve',approval(pending))).status,409);
 assert.deepEqual(await call(path,['run','--once'],'0'),{state:'idle'});
 // Shut down the entire local web server before a separate process can claim.
 await web.close();web=null;
 const done=await call(path,['run','--once']);
 assert.equal(done.id,pending.id);assert.equal(done.verifiedTasks,2);
 assert.deepEqual(await call(path,['run','--once']),{state:'idle'});
 web=await startLocalWeb({port:0,missionDemoPath:path});
 const again=await client(web);
 assert.notEqual(again.session.token,session.token);
  assertReceipts(await (await again.post('inspect',{id:pending.id})).json(),pending.id);
  // The newest run is still named exactly after a restart.
  const relisted=await (await again.post('list')).json();
  assert.equal(relisted.latestId,other.id);
  assert.deepEqual(relisted.jobs.map(j=>j.id),[other.id,pending.id]);
  assert.equal((await again.post('approve',approval(pending))).status,409);
});

const chromeEnabled=process.env.GITHUB_ACTIONS==='true'||process.env.ETERNYX_BROWSER_TEST==='1';
test('Chrome closes Mission Control before the local watcher runs, then reopens the same verified job',{skip:!chromeEnabled,timeout:90000},async t=>{
 const path=pathFixture(t);
 const web=await startLocalWeb({port:0,missionDemoPath:path});
 t.after(()=>web.close());
 const request=async(endpoint,route,method='POST',body,timeout=10000)=>{
  const r=await fetch(endpoint+route,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(timeout)});
  const {value}=await r.json();if(!r.ok)throw Error(value?.message??'WebDriver command failed');return value;
 };
 const {driver,endpoint,sessionId}=await startTestBrowser(
  ()=>launchTestDriver('chromedriver',['--port=0']),
  async endpoint=>(await request(endpoint,'/session','POST',{capabilities:{alwaysMatch:{
   browserName:'chrome','goog:chromeOptions':{args:['--headless=new','--disable-dev-shm-usage','--disable-background-networking']}
  }}},25000)).sessionId,
  {signal:t.signal}
 );
 const base='/session/'+sessionId;
 const cmd=(route,method,body)=>request(endpoint,base+route,method,body);
 const script=(source,...args)=>cmd('/execute/sync','POST',{script:source,args});
 async function wait(fn,message){
  for(let i=0;i<120;i++){const v=await fn();if(v)return v;await delay(50);}
  assert.fail(message);
 }
 async function element(selector){
  return (await cmd('/element','POST',{using:'css selector',value:selector}))['element-6066-11e4-a52e-4f735466cecf'];
 }
 const click=async selector=>cmd('/element/'+await element(selector)+'/click','POST',{});
 let watcher;
 try{
  await cmd('/window/rect','POST',{width:390,height:850});
  await cmd('/url','POST',{url:web.origin});
  const old=await cmd('/window','GET');
  const blank=(await cmd('/window/new','POST',{type:'tab'})).handle;
  await cmd('/window','POST',{handle:old});
  await wait(()=>script("return !document.querySelector('#mission-demo').hidden && !document.querySelector('#mission-demo-prepare').disabled"),'demo panel did not load');
  await click('#mission-demo-prepare');
  const job=await wait(()=>script("const s=document.querySelector('#mission-demo-record').textContent;return s.includes('awaiting_review')?JSON.parse(s):false"),'review did not appear');
  assert.equal(job.manifest.graph.tasks.length,2);assert.equal(job.result,null);
  assert.equal(await script("return document.querySelector('#mission-demo-approve').disabled"),true);
  await cmd('/element/'+await element('#mission-demo-command')+'/value','POST',{text:job.approvalCommand});
  await click('#mission-demo-approve');
  await wait(()=>script("return JSON.parse(document.querySelector('#mission-demo-record').textContent).state==='approved'"),'approval did not appear');
  assert.deepEqual(await cmd('/window','DELETE'),[blank]);
  // The worker process is deliberately not started until the approved tab is gone.
  watcher=spawn(process.execPath,[cli,'run','--watch'],{env:env(path),stdio:['ignore','pipe','pipe']});
  const stopped=new Promise((resolve,reject)=>{watcher.once('error',reject);watcher.once('close',resolve);});
  stopped.catch(()=>{});
  let out='',err='';
  watcher.stdout.on('data',chunk=>out+=chunk);watcher.stderr.on('data',chunk=>err+=chunk);
  const completed=await wait(()=>out.split('\n').filter(Boolean).map(line=>{try{return JSON.parse(line);}catch{return {};}}).find(x=>x.state==='completed'),'worker did not complete after the tab closed');
  assert.equal(completed.id,job.id);assert.equal(completed.verifiedTasks,2);
  watcher.kill('SIGTERM');
  assert.equal(await Promise.race([stopped,delay(5000,null,{ref:false})]),0,err);
  assert.ok(out.includes('"state":"stopped"'));
  await cmd('/window','POST',{handle:blank});
  await cmd('/url','POST',{url:web.origin});
  const reopened=await wait(()=>script("const s=document.querySelector('#mission-demo-record').textContent;return s.includes('completed')?JSON.parse(s):false"),'persisted receipts did not reappear');
  assertReceipts(reopened,job.id);
  assert.equal(await script("return document.querySelector('#mission-demo-approve').disabled"),true);
 }finally{
  if(watcher&&watcher.exitCode===null&&watcher.signalCode===null)watcher.kill('SIGKILL');
  try{await cmd('','DELETE');}finally{await driver.stop();}
 }
});
