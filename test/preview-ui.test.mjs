import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {startPreviewRuntime} from '../src/preview-runtime.mjs';

const CHROME_CANDIDATES=['/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser'];
const chrome=CHROME_CANDIDATES.find(path=>existsSync(path))??null;

// A small Chrome DevTools Protocol client. Only a local headless Chrome on
// IPv4 loopback is contacted, and only for the fixed journey below.
async function launch(url){
 const profile=mkdtempSync(join(tmpdir(),'eternyx-preview-chrome-'));
 const child=spawn(chrome,['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--remote-debugging-port=0','--user-data-dir='+profile,url],{stdio:['ignore','pipe','pipe']});
 let port=null;
 child.stderr.on('data',chunk=>{
  const m=/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(chunk+'');
  if(m)port=Number(m[1]);
 });
 const deadline=Date.now()+20000;
 while(port===null&&Date.now()<deadline)await delay(100);
 if(port===null){child.kill('SIGKILL');throw Error('CHROME_START_FAILED');}
 const targets=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
 const page=targets.find(t=>t.type==='page'&&String(t.url).startsWith('http'));
 if(!page){child.kill('SIGKILL');throw Error('CHROME_PAGE_MISSING');}
 const socket=new WebSocket(page.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve);socket.addEventListener('error',()=>reject(Error('CHROME_SOCKET_FAILED')));});
 let id=0;
 const pending=new Map();
 socket.addEventListener('message',event=>{
  const message=JSON.parse(event.data);
  if(message.id&&pending.has(message.id)){pending.get(message.id)(message);pending.delete(message.id);}
 });
 const send=(method,params={})=>new Promise((resolve,reject)=>{
  const requestId=++id;
  pending.set(requestId,message=>message.error?reject(Error('CDP '+message.error.message)):resolve(message.result));
  socket.send(JSON.stringify({id:requestId,method,params}));
 });
 const evaluate=async expression=>{
  const result=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
  if(result.exceptionDetails)throw Error('PAGE_ERROR');
  return result.result.value;
 };
 const waitFor=async (expression,timeoutMs=20000)=>{
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline){
   if(await evaluate(expression))return true;
   await delay(150);
  }
  return false;
 };
 return {
  evaluate,
  waitFor,
  // Chrome keeps writing to its profile for a moment after the kill, so a
  // single rmdir can race and fail with ENOTEMPTY. Retry briefly rather than
  // letting teardown turn a passing test into a failure.
  close:async()=>{try{socket.close();}catch{}child.kill('SIGKILL');rmSync(profile,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
 };
}

test('a person can sign up, prepare a mission, approve it and read the receipt',{skip:chrome?false:'Chrome is not installed'},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'eternyx-preview-ui-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const runtime=await startPreviewRuntime({port:0,host:'127.0.0.1',accountsPath:join(dir,'accounts.sqlite'),memoryPath:join(dir,'memory.sqlite'),historyPath:join(dir,'missions.sqlite')});
 t.after(()=>runtime.close());
 const page=await launch(runtime.origin+'/');
 t.after(()=>page.close());
 await page.waitFor("document.getElementById('show-sign-up')!==null");
 assert.equal(await page.evaluate("document.getElementById('workspace').hidden"),true);
 await page.evaluate("document.getElementById('show-sign-up').click()");
 await page.evaluate("document.getElementById('sign-up-email').value='ui@example.com';document.getElementById('sign-up-password').value='correct horse battery';document.getElementById('sign-up-form').requestSubmit();");
 assert.equal(await page.waitFor("document.getElementById('workspace').hidden===false"),true);
 assert.equal(await page.evaluate("document.getElementById('account-state').textContent.includes('ui@example.com')"),true);
 // The guided start panel is the first thing a new account sees, and an
 // example chip must fill the planner for someone who does not know what to
 // type. It only fills the field; nothing is planned until they ask.
 assert.equal(await page.evaluate("document.getElementById('start').offsetParent!==null"),true);
 assert.equal(await page.evaluate("document.querySelectorAll('#example-chips .chip').length"),4);
 await page.evaluate("document.querySelector('#example-chips .chip').click()");
 assert.equal(await page.evaluate("document.getElementById('objective').value"),'Compute the sum of 480 and 512.');
 // The manual mission path needs no model, so the browser leg measures the
 // interface and the review path rather than the model's behaviour.
 await page.evaluate("document.getElementById('manual-form').requestSubmit()");
 assert.equal(await page.waitFor("document.getElementById('review-state').textContent==='Awaiting approval'"),true);
 assert.equal(await page.evaluate("document.getElementById('confirmation').disabled"),false);
 await page.evaluate("document.getElementById('confirmation').checked=true;document.getElementById('confirmation').dispatchEvent(new Event('change'));");
 assert.equal(await page.evaluate("document.getElementById('execute').disabled"),false);
 await page.evaluate("document.getElementById('execute').click()");
 assert.equal(await page.waitFor("document.getElementById('status').textContent.includes('verified')"),true);
 const receipts=await page.evaluate("document.getElementById('receipt-summary').textContent");
 assert.ok(receipts.includes('math.sum'));
 // The executed mission lands in the ledger as a disclosure: collapsed it
 // shows the objective, when it ran and its status; opened it shows the exact
 // stored task graph, which is what "Review this again" would replay.
 assert.equal(await page.waitFor("document.querySelectorAll('#history-list details.history-item').length===1"),true);
 assert.equal(await page.evaluate("document.querySelector('#history-list .history-when').textContent.length>0"),true);
 assert.equal(await page.evaluate("document.querySelector('#history-list .history-item .tag').textContent"),'completed');
 const beforeOpen=await page.evaluate("(()=>{const n=document.querySelector('#history-list .history-tasks');return n!==null&&n.offsetParent!==null;})()");
 assert.equal(beforeOpen,false,'the task graph must stay collapsed until opened');
 await page.evaluate("document.querySelector('#history-list details.history-item').open=true");
 assert.equal(await page.evaluate("(()=>{const n=document.querySelector('#history-list .history-tasks');return n!==null&&n.offsetParent!==null;})()"),true);
 assert.equal(await page.evaluate("document.querySelectorAll('#history-list .history-tasks li').length"),1);
 assert.ok(await page.evaluate("document.querySelector('#history-list .history-tasks').textContent.includes('math.sum')"));
 // Reviewing it again loads a fresh review and does not execute anything.
 await page.evaluate("[...document.querySelectorAll('#history-list button')].find(b=>b.textContent==='Review this again').click()");
 assert.equal(await page.waitFor("document.getElementById('review-state').textContent==='Awaiting approval'"),true);
 assert.equal(await page.evaluate("document.getElementById('status').textContent.includes('verified')"),true,'replay must not run anything');
});
