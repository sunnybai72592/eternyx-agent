import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {startLocalWeb} from '../src/local-web.mjs';
import {launchTestDriver,startTestBrowser} from './helpers/browser-driver.mjs';

const cli=fileURLToPath(new URL('../src/runtime-cli.mjs',import.meta.url));
const enabled=process.env.GITHUB_ACTIONS==='true'||process.env.ETERNYX_BROWSER_TEST==='1';

test('Chrome reviews, cancels, approves and inspects receipts with the keyboard on a phone width',{skip:!enabled,timeout:180000},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mission-control-browser-')),path=join(dir,'queue.sqlite');
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const web=await startLocalWeb({port:0,missionDemoPath:path});
 t.after(()=>web.close());
 const request=async(endpoint,route,method='POST',body,budget=10000)=>{
  const response=await fetch(endpoint+route,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(budget)});
  const {value}=await response.json();
  if(!response.ok)throw Error(value?.message??'WebDriver command failed');
  return value;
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
 async function wait(source,message){
  for(let i=0;i<160;i++){const value=await script(source);if(value)return value;await delay(50);}
  assert.fail(message??'Timed out waiting for '+source);
 }
 async function element(selector){
  return (await cmd('/element','POST',{using:'css selector',value:selector}))['element-6066-11e4-a52e-4f735466cecf'];
 }
 // Enter activates a focused control, exactly as an operator pressing the key.
 const activate=async selector=>{
  const id=await element(selector);
  await cmd('/element/'+id+'/value','POST',{text:'\uE007'});
 };
 // Space toggles a focused checkbox.
 const toggle=async selector=>{
  const id=await element(selector);
  await cmd('/element/'+id+'/value','POST',{text:'\uE00D'});
 };
 // Tab moves the focus ring through the page, so the form is reachable by keyboard.
 const pressTab=async()=>cmd('/actions','POST',{actions:[{type:'key',id:'keyboard',actions:[{type:'keyDown',value:'\uE004'},{type:'keyUp',value:'\uE004'}]}]});
 const tabTo=async(id,max=80)=>{
  for(let i=0;i<max;i++){
   await pressTab();
   if(await script("return document.activeElement?.id")===id)return true;
  }
  return false;
 };
 try{
  for(const width of [1280,390]){
   await cmd('/window/rect','POST',{width,height:850});
   await cmd('/url','POST',{url:web.origin});
   await wait("return document.querySelector('#connection')?.textContent==='Online'","the page did not load");
   await wait("return !document.querySelector('#review-button').disabled",'the manual mission form stayed disabled');
   // Nothing scrolls sideways at this width.
   assert.equal(await script("return document.documentElement.scrollWidth<=document.documentElement.clientWidth"),true);
   assert.equal(await script("const p=document.querySelector('#results');return p.scrollWidth<=p.clientWidth"),true);
   // Touch targets are large enough to press.
   assert.equal(await script("return ['#review-button','#execute','#cancel'].every(s=>document.querySelector(s).getBoundingClientRect().height>=44)"),true);
   // The keyboard reaches the controls and the focus ring is visible.
   assert.equal(await tabTo('objective'),true);
   assert.equal(await script("return document.activeElement.id"),'objective');
   assert.equal(await script("return getComputedStyle(document.querySelector('#objective')).outlineStyle"),'solid');
   assert.equal(await script("return getComputedStyle(document.querySelector('#objective')).outlineWidth"),'3px');
   await activate('#review-button');
   await wait("return document.querySelector('#mission-progress-status').textContent.startsWith('1 task(s) awaiting authorization')",'the review did not appear');
   assert.equal(await script("return document.querySelector('#execute').disabled"),true);
   await activate('#cancel');
   await wait("return document.querySelector('#status').textContent==='Review cancelled. No task executed.'",'the cancellation did not confirm');
   assert.equal(await script("return document.querySelector('#execute').disabled"),true);
   // Approve the same review again and inspect the verified receipts.
   await activate('#review-button');
   await wait("return !document.querySelector('#confirmation').disabled",'the review was not ready for approval');
   await toggle('#confirmation');
   assert.equal(await script("return document.querySelector('#confirmation').checked"),true);
   await activate('#execute');
   await wait("return document.querySelector('#status').textContent.startsWith('1 of 1 task receipts reported verified')",'the receipts did not report verification');
   assert.equal(await script("return JSON.parse(document.querySelector('#output').textContent).receipts[0].output.sum"),45);
   assert.equal(await script("return document.querySelector('#receipt-summary').querySelectorAll('.summary-item.verified').length"),1);
   assert.equal(await script("return document.querySelector('#receipt-freshness').dataset.state"),'current');
   assert.match(await script("return document.querySelector('#receipt-freshness').textContent"),/belong to the mission that was approved/);
   // Changing the inputs marks the visible receipts as an earlier mission.
   await script("const p=document.querySelector('#payload');p.value='1, 2';p.dispatchEvent(new Event('input',{bubbles:true}));");
   assert.equal(await script("return document.querySelector('#receipt-freshness').dataset.state"),'stale');
   assert.match(await script("return document.querySelector('#receipt-freshness').textContent"),/earlier mission/);
   assert.equal(await script("return document.querySelector('#receipt-summary').querySelectorAll('.summary-item').length"),1);
  }
  // The saved rehearsal runs are ordered, and an earlier run is labelled as one.
  await cmd('/window/rect','POST',{width:390,height:850});
  await cmd('/url','POST',{url:web.origin});
  await wait("return !document.querySelector('#mission-demo').hidden && !document.querySelector('#mission-demo-prepare').disabled",'the rehearsal panel did not load');
   await activate('#mission-demo-prepare');
   await wait("const t=document.querySelector('#mission-demo-record').textContent;return t.startsWith('{')&&JSON.parse(t).state==='awaiting_review'",'the first run did not appear');
   const first=await script("return JSON.parse(document.querySelector('#mission-demo-record').textContent).id");
   // The exact approval command must be typed before the approval is accepted.
   await script("const r=JSON.parse(document.querySelector('#mission-demo-record').textContent),i=document.querySelector('#mission-demo-command');i.value=r.approvalCommand;i.dispatchEvent(new Event('input',{bubbles:true}));");
   await wait("return !document.querySelector('#mission-demo-approve').disabled",'the approval command was never accepted');
   await activate('#mission-demo-approve');
   await wait("const t=document.querySelector('#mission-demo-record').textContent;return t.startsWith('{')&&JSON.parse(t).state==='approved'",'the approval did not appear');
   const done=await promisify(execFile)(process.execPath,[cli,'run','--once'],{env:{...process.env,ETERNYX_MISSION_DEMO:'1',ETERNYX_RUNTIME_QUEUE_PATH:path},timeout:20000});
   assert.equal(JSON.parse(done.stdout).id,first);
   await activate('#mission-demo-refresh');
   await wait("const t=document.querySelector('#mission-demo-record').textContent;return t.startsWith('{')&&JSON.parse(t).state==='completed'",'the verified receipts did not reappear');
  await activate('#mission-demo-prepare');
  await wait("return document.querySelector('#mission-demo-jobs').options.length===2",'the second run did not appear');
  const options=await script("return Array.from(document.querySelector('#mission-demo-jobs').options).map(o=>[o.value,o.textContent])");
  assert.equal(options.length,2);
  assert.ok(options[0][1].endsWith('(latest run)'));
  assert.ok(options[1][1].endsWith('(earlier run)'));
  assert.equal(options[0][0]!==options[1][0],true);
  assert.equal(await script("return document.querySelector('#mission-demo-freshness').dataset.state"),'latest');
  // Select the earlier run: its receipts stay readable but are marked earlier.
  await script("const s=document.querySelector('#mission-demo-jobs');s.value=s.options[1].value;s.dispatchEvent(new Event('change',{bubbles:true}));");
  await wait("return document.querySelector('#mission-demo-freshness').dataset.state==='earlier'",'the earlier run was not labelled');
  assert.match(await script("return document.querySelector('#mission-demo-freshness').textContent"),/earlier run/i);
  assert.match(await script("return document.querySelector('#mission-demo-freshness').textContent"),/not the latest one/);
  assert.equal(await script("return JSON.parse(document.querySelector('#mission-demo-record').textContent).id"),options[1][0]);
 }finally{
  try{await cmd('','DELETE');}finally{await driver.stop();}
 }
});
