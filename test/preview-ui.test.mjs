import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {startPreviewRuntime} from '../src/preview-runtime.mjs';
import {createModelRouter} from '../src/model-router.mjs';

const CHROME_CANDIDATES=['/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/chromium-headless-shell'];
const chrome=CHROME_CANDIDATES.find(path=>existsSync(path))??null;

// A small Chrome DevTools Protocol client. Only a local headless Chrome on
// IPv4 loopback is contacted, and only for the fixed journey below.
//
// Every wait in here is bounded. A browser that stops answering must fail
// its test, not hold the whole suite open: a promise that never settles is
// the one thing that can hang a run that is otherwise finished.
async function launch(url){
  const profile=mkdtempSync(join(tmpdir(),'eternyx-preview-chrome-'));
  // The browser is given its own process group so the whole tree it starts
  // can be killed at the end of the journey. A browser that outlives its test
  // keeps the suite waiting for it.
  const child=spawn(chrome,['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--remote-debugging-port=0','--user-data-dir='+profile,url],{stdio:['ignore','pipe','pipe'],detached:true});
  let port=null;
  child.stderr.on('data',chunk=>{
   const m=/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(chunk+'');
   if(m)port=Number(m[1]);
  });
  let socket=null;
  // One cleanup for every exit from this function. The helper processes of
  // the browser inherit its standard error pipe, so killing only the process
  // this file started leaves that pipe open, keeps the event loop alive and
  // hangs the suite after the test has already passed.
  const cleanup=async()=>{
   try{socket?.close();}catch{}
   try{process.kill(-child.pid,'SIGKILL');}catch{}
   try{child.kill('SIGKILL');}catch{}
   try{child.stderr?.destroy();}catch{}
   try{child.stdout?.destroy();}catch{}
   try{child.unref();}catch{}
  };
  const deadline=Date.now()+60000;
  while(port===null&&Date.now()<deadline)await delay(100);
  if(port===null){await cleanup();throw Error('CHROME_START_FAILED');}
  let targets=[];
  try{
   const response=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(15000)});
   targets=await response.json();
  }catch{await cleanup();throw Error('CHROME_LIST_FAILED');}
  const page=targets.find(t=>t.type==='page'&&String(t.url).startsWith('http'));
  if(!page){await cleanup();throw Error('CHROME_PAGE_MISSING');}
  socket=new WebSocket(page.webSocketDebuggerUrl);
  try{
   await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('CHROME_SOCKET_TIMEOUT')),20000);
    socket.addEventListener('open',()=>{clearTimeout(timer);resolve();});
    socket.addEventListener('error',()=>{clearTimeout(timer);reject(Error('CHROME_SOCKET_FAILED'));});
   });
  }catch{await cleanup();throw Error('CHROME_SOCKET_FAILED');}
  let id=0;
  const pending=new Map();
  const settle=message=>{
   const entry=pending.get(message.id);
   if(!entry)return;
   pending.delete(message.id);
   entry(message);
  };
  socket.addEventListener('message',event=>{
   let message=null;
   try{message=JSON.parse(event.data);}catch{return;}
   if(message&&message.id)settle(message);
  });
  // A browser that goes away leaves requests unanswered. They are failed here
  // instead of waiting forever.
  socket.addEventListener('close',()=>{
   for(const [key,entry] of pending)pending.delete(key),entry({error:{message:'CHROME_CLOSED'}});
  });
  const send=(method,params={})=>new Promise((resolve,reject)=>{
   const requestId=++id;
   const timer=setTimeout(()=>{
    pending.delete(requestId);
    reject(Error('CDP_TIMEOUT'));
   },30000);
   pending.set(requestId,message=>{
    clearTimeout(timer);
    if(message.error)reject(Error('CDP '+message.error.message));
    else resolve(message.result);
   });
   try{socket.send(JSON.stringify({id:requestId,method,params}));}catch(error){clearTimeout(timer);pending.delete(requestId);reject(Error('CDP_SEND_FAILED'));}
  });
  const evaluate=async expression=>{
   const result=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
   if(result.exceptionDetails)throw Error('PAGE_ERROR');
   return result.result.value;
  };
  const waitFor=async (expression,timeoutMs=20000)=>{
   const deadline=Date.now()+timeoutMs;
   while(Date.now()<deadline){
    // A page that is still navigating answers with an error for a moment.
    // That is not a failure of the journey, so the wait keeps trying and
    // reports the truth at the end: the expression was never true.
    let value=false;
    try{
     value=await evaluate(expression);
    }catch{
     value=false;
    }
    if(value)return true;
    await delay(150);
   }
   return false;
  };
  // The page marks itself ready once the handlers are attached. Clicking
  // before that would submit the sign-up form natively and reload the page,
  // which looks like a sign-up that never finished.
  try{
   if(!await waitFor("document.documentElement.dataset.previewReady==='1'"))throw Error('CHROME_PAGE_NOT_READY');
  }catch(error){await cleanup();throw error;}
  return {
   evaluate,
   waitFor,
   // Chrome keeps writing to its profile for a moment after the kill, so a
   // single rmdir can race and fail with ENOTEMPTY. Retry briefly rather than
   // letting teardown turn a passing test into a failure.
   close:async()=>{
    await cleanup();
    rmSync(profile,{recursive:true,force:true,maxRetries:10,retryDelay:100});
   }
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
 // The conversation opens the way the assistant it is modelled on opens:
 // empty, with no onboarding card and no example chips to click.
 assert.equal(await page.evaluate("document.getElementById('start')===null"),true);
 assert.equal(await page.evaluate("document.querySelectorAll('#example-chips .chip').length"),0);
 assert.equal(await page.evaluate("document.querySelectorAll('#chat-log .turn').length"),0);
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

// The agent in the conversation.
//
// The model is stubbed here so the browser leg measures the interface and
// the agent's rules, not the local model's behaviour. The plan the stub
// writes is the same shape the real planner has to produce.
const AGENT_PLAN=JSON.stringify({
 objective:'Compute the sum of 480 and 512.',
 steps:[
  {id:'s1',kind:'tool',title:'Sum',tool:'math.sum',input:{values:[480,512]}},
  {id:'s2',kind:'respond',title:'Answer',text:'The total is 992.'}
 ]
});
const AGENT_APPROVAL_PLAN=JSON.stringify({
 objective:'Delete the record.',
 steps:[
  {id:'s1',kind:'approval',title:'Confirm',question:'Delete the record?',risk:'high'},
  {id:'s2',kind:'respond',title:'Answer',text:'Deleted.'}
 ]
});
function agentRouter(reply,seen){
  return createModelRouter({
   mode:'local-rehearsal',
   providers:[{id:'stub',adapter:{generate:async request=>{
    // The objective the planner was given is kept, so a test can check what
    // actually reached the model rather than what the page displayed.
    if(seen)seen.push(request&&typeof request.objective==='string'?request.objective:'');
    return reply;
   }},maxActive:1}],
   routes:{planning:'stub',chat:'stub'},
   maxCalls:16,maxActive:1,maxInputBytes:262144
  });
 }
async function startAgentPreview(t,reply,{seen=null,memory=false}={}){
  const dir=mkdtempSync(join(tmpdir(),'eternyx-preview-agent-ui-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const runtime=await startPreviewRuntime({
   port:0,
   host:'127.0.0.1',
   accountsPath:join(dir,'accounts.sqlite'),
   museThreadsPath:join(dir,'muse-threads.sqlite'),
   museMemoryPath:join(dir,'muse-memory.sqlite'),
   memoryPath:memory?join(dir,'memory.sqlite'):null,
   modelRouter:agentRouter(reply,seen)
  });
 t.after(()=>runtime.close());
 const page=await launch(runtime.origin+'/');
 t.after(()=>page.close());
await page.waitFor("document.getElementById('show-sign-up')!==null");
  await page.evaluate("document.getElementById('show-sign-up').click()");
  await page.evaluate("document.getElementById('sign-up-email').value='agent@example.com';document.getElementById('sign-up-password').value='correct horse battery';document.getElementById('sign-up-form').requestSubmit();");
  assert.equal(await page.waitFor("document.getElementById('workspace').hidden===false"),true,'the sign-up should finish');
  return page;
}

test('a goal in the composer becomes an agent turn with its plan and evidence',{skip:chrome?false:'Chrome is not installed'},async t=>{
 const page=await startAgentPreview(t,AGENT_PLAN);
 // The conversation starts empty; there is no onboarding card to dismiss,
 // and the agent is there in its own turn saying hello.
 assert.equal(await page.evaluate("document.getElementById('start')===null"),true);
 assert.equal(await page.evaluate("document.querySelectorAll('#chat-log .turn').length"),0);
 assert.equal(await page.evaluate("document.querySelectorAll('#chat-greeting .turn.agent').length"),1);
 assert.equal(await page.waitFor("(()=>{const i=document.querySelector('#chat-greeting .avatar-img');return !!i&&i.naturalWidth>0;})()"),true);
 // The composer sits at the bottom of the window, the way it does in the
 // reference, and not halfway down an empty column.
 assert.equal(await page.evaluate("Math.abs(Math.round(innerHeight-document.querySelector('.composer-dock').getBoundingClientRect().bottom))<80"),true);
 await page.evaluate("document.getElementById('objective').value='Compute the sum of 480 and 512.';document.getElementById('chat-form').requestSubmit();");
 assert.equal(await page.waitFor("document.querySelectorAll('#chat-log .turn.agent').length===1"),true);
 // The agent wears a portrait, the way the reference does.
 assert.equal(await page.waitFor("(()=>{const i=document.querySelector('#chat-log .turn.agent .avatar-img');return !!i&&i.naturalWidth>0;})()"),true);
 // The person's turn says what they asked, in the warm tone.
 const userText=await page.evaluate("document.querySelector('#chat-log .turn.user .bubble').textContent");
 assert.equal(userText,'Compute the sum of 480 and 512.');
 // The agent's turn carries the plan it ran and the evidence it produced.
 const agentText=await page.evaluate("document.querySelector('#chat-log .turn.agent').textContent");
 assert.ok(agentText.includes('math.sum'),'the plan names the tool it ran');
 assert.ok(agentText.includes('The total is 992.'),'the answer is in the turn');
 assert.ok(agentText.includes('verified'),'the evidence carries its verified status');
 assert.ok(agentText.includes('992'),'the evidence carries the output');
 // The thread drawer reads the threads back from the server.
 await page.evaluate("document.getElementById('chats-toggle').click()");
 assert.equal(await page.waitFor("document.querySelectorAll('#thread-list .thread-item').length===1"),true);
 assert.ok(await page.evaluate("document.getElementById('thread-list').textContent.includes('Compute the sum of 480 and 512.')"));
});

test('a step that needs a decision asks in the conversation and resumes on approval',{skip:chrome?false:'Chrome is not installed'},async t=>{
 const page=await startAgentPreview(t,AGENT_APPROVAL_PLAN);
 await page.evaluate("document.getElementById('objective').value='Delete the record.';document.getElementById('chat-form').requestSubmit();");
 assert.equal(await page.waitFor("document.getElementById('agent-approve')!==null"),true);
 assert.ok(await page.evaluate("document.getElementById('chat-log').textContent.includes('Delete the record?')"));
 // The approval is a typed one-use confirmation sent by the button, and the
 // run only continues once the answer comes back.
 await page.evaluate("document.getElementById('agent-approve').click()");
 assert.equal(await page.waitFor("document.getElementById('chat-status').textContent.includes('accepted')"),true);
 assert.equal(await page.waitFor("document.getElementById('chat-log').textContent.includes('Deleted.')"),true);
});

test('a note attached to a message is drawn in the turn and travels with it',{skip:chrome?false:'Chrome is not installed'},async t=>{
 const seen=[];
 const page=await startAgentPreview(t,AGENT_PLAN,{seen,memory:true});
 // A note is saved in Memory first: the attach menu attaches a note of the
 // account's own, not a file from somewhere else.
 await page.evaluate("document.getElementById('rail-memory').click()");
 await page.evaluate("document.getElementById('memory-title').value='Q3 numbers';document.getElementById('memory-body').value='Revenue was 480 and the rest was 512.';document.getElementById('memory-form').requestSubmit();");
 assert.equal(await page.waitFor("document.getElementById('memory-list').textContent.includes('Q3 numbers')"),true,'the note is saved');
 // It is attached from the composer and waits there until the message goes.
 await page.evaluate("document.getElementById('rail-chats').click()");
 await page.evaluate("document.getElementById('attach-button').click()");
 await page.evaluate("document.getElementById('attach-note').click()");
 assert.equal(await page.waitFor("document.getElementById('chat-attachments').textContent.includes('Q3 numbers')"),true,'the note is on the composer');
 // The message carries the note, and the note is drawn in the person's turn.
 await page.evaluate("document.getElementById('objective').value='Compute the sum of 480 and 512.';document.getElementById('chat-form').requestSubmit();");
 assert.equal(await page.waitFor("document.querySelectorAll('#chat-log .turn.agent').length===1"),true);
 assert.ok(await page.evaluate("document.querySelector('#chat-log .turn.user .doc-card').textContent.includes('Q3 numbers')"),'the turn shows the document');
 assert.ok(await page.evaluate("document.querySelector('#chat-log .turn.user .doc-card').textContent.includes('Revenue was 480')"),'the document carries the note');
 // The agent was given the note as well: it is never asked about a document
 // it was not shown.
 assert.ok(seen.some(objective=>objective.includes('Revenue was 480')),'the note travelled with the goal');
 assert.ok(seen.some(objective=>objective.includes('Compute the sum of 480 and 512.')),'the goal travelled too');
 // The composer is clear of the note once it has been sent.
 assert.equal(await page.evaluate("document.getElementById('chat-attachments').hidden"),true);
});

