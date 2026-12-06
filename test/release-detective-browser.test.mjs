import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {startLocalWeb} from '../src/local-web.mjs';
import {launchTestDriver,startTestBrowser} from './helpers/browser-driver.mjs';

const enabled=process.env.GITHUB_ACTIONS==='true'||process.env.ETERNYX_BROWSER_TEST==='1';
const base='a'.repeat(40), head='b'.repeat(40);

test('Chrome confirms exact Release Detective inputs and shows a linked, transient report',
 {skip:!enabled,timeout:90000}, async t=>{
 let calls=0;
 const off=await startLocalWeb({port:0});
 t.after(()=>off.close());
 const web=await startLocalWeb({port:0,releaseDetectiveEnabled:true,releaseFetch:async raw=>{
  calls++;const url=new URL(raw);
  assert.equal(url.origin,'https://api.github.com');
  if(url.pathname.includes('/compare/')){
   assert.ok(url.pathname.endsWith(base+'...'+head));
   return Response.json({base_commit:{sha:base},status:'ahead',ahead_by:1,behind_by:0,
    files:[{filename:'README.md',status:'modified',additions:1,deletions:0}]});
  }
  if(url.pathname.endsWith('/actions/runs'))return Response.json({total_count:1,workflow_runs:[
   {id:42,name:'Genesis CI',head_sha:head,event:'push',status:'completed',conclusion:'success'}]});
  return new Response(null,{status:429});
 }});
 t.after(()=>web.close());
 async function request(origin,path,method,body,signal=t.signal){
  const timeout=AbortSignal.timeout(25000);
  const response=await fetch(origin+path,{method,headers:{'Content-Type':'application/json'},
   body:body===undefined?undefined:JSON.stringify(body),signal:signal?AbortSignal.any([timeout,signal]):timeout});
  const {value}=await response.json();
  if(!response.ok)throw Error(value?.message??'WebDriver request failed');
  return value;
 }
 const {driver,endpoint,sessionId}=await startTestBrowser(
  ()=>launchTestDriver(process.env.ETERNYX_CHROMEDRIVER||'chromedriver',['--port=0']),
  async origin=>{
   const chrome={args:['--headless=new','--disable-dev-shm-usage','--disable-background-networking']};
   if(process.env.ETERNYX_CHROME_BINARY)chrome.binary=process.env.ETERNYX_CHROME_BINARY;
   const session=await request(origin,'/session','POST',{capabilities:{alwaysMatch:{browserName:'chrome','goog:chromeOptions':chrome}}});
   return session.sessionId;
  },{signal:t.signal});
 const path='/session/'+sessionId;
 const send=(suffix,body)=>request(endpoint,path+suffix,'POST',body);
 const script=(source,...args)=>send('/execute/sync',{script:source,args});
 async function wait(source){
  for(let i=0;i<140;i++){if(await script(source))return;await delay(50,null,{signal:t.signal});}
  assert.fail('Timed out waiting for the expected Release Detective state');
 }
 async function click(selector){
  const result=await send('/element',{using:'css selector',value:selector});
  await send('/element/'+result['element-6066-11e4-a52e-4f735466cecf']+'/click',{});
 }
 const set=(id,value)=>script("const el=document.getElementById(arguments[0]); el.value=arguments[1]; el.dispatchEvent(new Event('input',{bubbles:true}));",id,value);
 try{
  await send('/url',{url:off.origin});
  await wait("return document.getElementById('connection').textContent==='Online'");
  assert.equal(await script("return document.getElementById('release-detective').hidden"),true);
  await send('/url',{url:web.origin});
  await wait("return !document.getElementById('release-detective').hidden");
  await set('release-repo','example/repo');
  await set('release-base',base);
  await set('release-head',head);
  assert.equal(await script("return document.getElementById('release-run').disabled"),true);
  await click('#release-consent');
  await set('release-head',base);
  assert.equal(await script("return !document.getElementById('release-consent').checked && document.getElementById('release-run').disabled"),true);
  assert.equal(calls,0);
  await set('release-head',head);
  await click('#release-consent');
  await click('#release-run');
  await wait("return !document.getElementById('release-report').hidden");
  assert.equal(calls,3);
  assert.match(await script("return document.getElementById('release-summary').textContent"),/modified README\.md/);
  assert.match(await script("return document.getElementById('release-status').textContent"),/unavailable or limited/);
  assert.deepEqual(await script("return Array.from(document.querySelectorAll('#release-sources a'), a=>a.href)"),[
   'https://github.com/example/repo/compare/'+base+'...'+head,'https://github.com/example/repo/actions/runs/42']);
  await send('/refresh',{});
  await wait("return !document.getElementById('release-detective').hidden");
  assert.equal(await script("return document.getElementById('release-report').hidden"),true);
  assert.equal(calls,3);
 }finally{
  try{await request(endpoint,path,'DELETE',undefined,null);}finally{await driver.stop();}
 }
});
