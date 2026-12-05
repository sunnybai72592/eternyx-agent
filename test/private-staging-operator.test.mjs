import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {createStagingWorker} from '../staging/worker.mjs';

const host='eternyx-agent-private-staging.example.workers.dev', origin='https://'+host;
const aud='a'.repeat(64), ctx={access:{aud,getIdentity:async()=>({user_uuid:'5be29726-dec4-40ad-badb-2501c968e15d',email:'operator@example.com'})}};
class Element{
 constructor(){this.textContent='';this.children=[];this.value='';this.hidden=false;this.disabled=false;}
 get options(){return this.children;}
 append(...children){this.children.push(...children);}
 replaceChildren(){this.children=[];this.value='';}
 focus(){this.focused=true;}
 click(){this.clicked=true;}
 remove(){this.removed=true;}
}
async function consoleFixture(t){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(readFileSync(new URL('../staging/001-sample-jobs.sql',import.meta.url),'utf8'));
 let clock=Date.UTC(2026,11,5,14);
 const env={STAGING_HOST:host,ACCESS_AUD:aud,STAGING_ALLOW_EMAILS:'operator@example.com',STAGING_PHASE:'active',
  STAGING_EXPIRES_AT:String(clock+3600000),STAGE_DB:{prepare(sql){return {bind(...args){
   const stmt=db.prepare(sql);return {first:async()=>stmt.get(...args)??null,all:async()=>({results:stmt.all(...args)}),run:async()=>({meta:{changes:Number(stmt.run(...args).changes)}})};
  }};}}};
 const worker=createStagingWorker({clock:()=>clock});
 const get=path=>worker.fetch(new Request(origin+path),env,ctx);
 const elements=new Map(),html=await (await get('/')).text();
 for(const [,id] of html.matchAll(/ id="([^"]+)"/g))elements.set(id,new Element());
 const el=id=>{assert.ok(elements.has(id),id);return elements.get(id);};
 const timers=new Map(), events=new Map(), requests=[];let next=0, failure=null, copied=null, downloaded=null;
 const document={body:new Element(),hidden:false,getElementById:el,createElement:()=>new Element(),addEventListener:(event,handler)=>events.set(event,handler)};
 class ClientDate extends Date{static now(){return clock;}constructor(...args){super(...(args.length?args:[clock]));}}
 const state=createContext({document,navigator:{clipboard:{writeText:async content=>{copied=content;}}},Date:ClientDate,
  Blob,URL:{createObjectURL:blob=>{downloaded=blob;return 'blob:fixture';},revokeObjectURL:()=>{}},performance:{now:()=>clock},setTimeout:(fn,ms)=>{timers.set(++next,{fn,ms});return next;},clearTimeout:id=>timers.delete(id),
  fetch:async (path,options)=>{
   requests.push(path);
   if(failure==='network')throw Error('offline');
   if(failure==='session')return {redirected:true};
   return worker.fetch(new Request(origin+path,{...options,headers:{...options.headers,origin}}),env,ctx);
  }});
 const script=await (await get('/stage.js')).text();
 await runInContext(script,state);
 const settle=()=>new Promise(resolve=>setImmediate(resolve));
 const click=async id=>{await el(id).onclick();await settle();};
 const advance=(ms)=>{clock+=ms;};
 const fire=async ms=>{const match=[...timers].find(([,x])=>x.ms===ms);assert.ok(match,'missing timer '+ms);timers.delete(match[0]);await match[1].fn();await settle();};
 await settle();
 return {el,click,advance,fire,env,timers,events,document,requests,getCopied:()=>copied,getDownload:()=>downloaded,migrate:()=>{for(const name of ['002-reconcile-totals.sql','003-text-analysis.sql','004-combined-mission.sql','005-composed-mission.sql'])db.exec(readFileSync(new URL('../staging/'+name,import.meta.url),'utf8'));},enableCheckpoints:()=>{db.exec(readFileSync(new URL('../staging/006-durable-checkpoints.sql',import.meta.url),'utf8'));env.STAGING_CHECKPOINTS='1';},setFailure:value=>failure=value,settle,worker};
}
test('operator review shows mode, fresh status and exact dependent tasks; copy is inert and expiry locks approval',async t=>{
 const b=await consoleFixture(t);
 assert.equal(b.el('stage-mode').textContent,'Execution window open');
 assert.match(b.el('last-check').textContent,/^Last verified update:/);
 await b.click('prepare');
 assert.equal(b.el('milestone').textContent,'Awaiting your review');
 assert.equal(b.el('mission-steps').children.length,2);
 assert.match(b.el('mission-steps').children[1].textContent,/after total/);
 assert.deepEqual(JSON.parse(b.el('mission-steps').children[0].children[0].textContent),{values:[12,25,8]});
 assert.match(b.el('approval-time').textContent,/5:00/);
 const exact=b.el('approval-command').textContent;
 await b.click('copy-approval');
 assert.equal(b.getCopied(),exact);
 assert.equal(b.el('command').value,'');
 assert.ok(b.el('approve').disabled);
 b.el('command').value=exact;b.el('command').oninput();
 assert.equal(b.el('approve').disabled,false);
 b.advance(300000);await b.fire(1000);
 assert.ok(b.el('approve').disabled);
 assert.match(b.el('approval-time').textContent,/expired/i);
 assert.equal(b.requests.includes('/api/approve'),false);
});
test('cancellation is explicit and session loss clears pending state, with a safe manual refresh',async t=>{
 const b=await consoleFixture(t);
 await b.click('prepare');
 await b.click('cancel');
 assert.equal(b.el('confirm-cancel').hidden,false);
 assert.ok(b.el('cancel-no').focused);
 assert.equal(b.requests.includes('/api/cancel'),false);
 await b.click('cancel-no');
 assert.ok(b.el('confirm-cancel').hidden);
 await b.click('cancel');await b.click('cancel-yes');
 assert.equal(b.el('milestone').textContent,'Cancelled');
 assert.equal(b.requests.filter(x=>x==='/api/cancel').length,1);
 b.advance(1);
 await b.click('prepare');
 b.el('command').value=b.el('approval-command').textContent;
 b.el('command').oninput();
 b.setFailure('session');await b.click('refresh');
 assert.ok(b.el('approve').disabled);
 assert.equal(b.el('command').value,'');
 assert.equal(b.el('approval-command').textContent,'');
 assert.equal(b.el('jobs').children.length,0);
 assert.equal(b.el('stage-mode').textContent,'Status unverified');
 assert.match(b.el('failure').textContent,/sign in/);
 b.setFailure(null);await b.click('refresh');
 assert.ok(b.el('failure').hidden);
 assert.equal(b.el('milestone').textContent,'Awaiting your review');
 assert.ok(b.el('approve').disabled);
});
test('queued polling backs off, stops while hidden, and shows the verified receipt on return',async t=>{
 const b=await consoleFixture(t);
 await b.click('prepare');
 b.el('command').value=b.el('approval-command').textContent;b.el('command').oninput();
 await b.click('approve');
 assert.equal(b.el('milestone').textContent,'Approved and queued');
 await b.fire(5000);
 assert.ok([...b.timers.values()].some(x=>x.ms===10000));
 b.document.hidden=true;b.events.get('visibilitychange')();
 assert.equal(b.timers.size,0);
 await b.worker.scheduled({cron:'* * * * *'},b.env);
 delete b.env.STAGING_EXPIRES_AT;b.env.STAGING_PHASE='evidence';
 b.document.hidden=false;await b.events.get('visibilitychange')();await b.settle();
 assert.equal(b.el('stage-mode').textContent,'Read-only receipts');
 assert.equal(b.el('milestone').textContent,'Verified and completed');
 assert.equal(b.el('receipt-summary').children.length,2);
 assert.ok(b.el('prepare').disabled);
 assert.equal(b.timers.size,0);
});

test('merged composer and receipt download work with the operator milestone on the same mission',async t=>{
 const b=await consoleFixture(t);b.migrate();
 assert.equal(b.el('composer-form').hidden,false);
 assert.ok(b.el('download-receipt').hidden);
 assert.equal(b.el('objective-form').hidden,false);
 await b.click('objective-example');await b.click('plan-objective');
 assert.equal(JSON.parse(b.el('objective-preview').textContent).supported,true);
 assert.equal(b.requests.includes('/api/prepare'),false);
 await b.click('use-objective-plan');
 assert.ok(JSON.parse(b.el('composer-json').value).tasks.length>0);
 await b.click('load-composer');await b.click('prepare-composed');
 assert.equal(b.el('mission-steps').children.length,5);
 assert.match(b.el('mission-steps').children[4].textContent,/after verify-first, verify-second/);
 b.el('command').value=b.el('approval-command').textContent;b.el('command').oninput();
 await b.click('approve');
 await b.worker.scheduled({cron:'* * * * *'},b.env);
 await b.click('refresh');
 assert.equal(b.el('milestone').textContent,'Verified and completed');
 assert.equal(b.el('download-receipt').hidden,false);
 await b.click('download-receipt');
 const receipt=JSON.parse(await b.getDownload().text());
 assert.equal(receipt.manifest.schema,'eternyx-stage-composed-v1');
 assert.equal(receipt.result.tasks.length,5);
 b.setFailure('session');await b.click('refresh');
 assert.ok(b.el('download-receipt').hidden);
 assert.equal(b.el('objective-preview').textContent,'');
});

test('checkpoint progress and confirmed running cancellation coexist with the operator controls',async t=>{
 const b=await consoleFixture(t);b.migrate();b.enableCheckpoints();
 await b.click('load-composer');await b.click('prepare-composed');
 b.el('command').value=b.el('approval-command').textContent;b.el('command').oninput();
 await b.click('approve');
 b.advance(60000);
 await b.worker.scheduled({cron:'* * * * *'},b.env);
 await b.click('refresh');
 assert.equal(b.el('milestone').textContent,'Worker is running');
 assert.match(b.el('status').textContent,/2 \/ 5 tasks checkpointed/);
 b.advance(240000);await b.click('refresh');
 assert.equal(b.el('cancel').disabled,false);
 await b.click('cancel');
 assert.equal(b.el('confirm-cancel').hidden,false);
 assert.equal(b.requests.includes('/api/cancel'),false);
 await b.click('cancel-yes');
 assert.equal(b.el('milestone').textContent,'Cancelled');
 await b.worker.scheduled({cron:'* * * * *'},b.env);
 await b.click('refresh');
 assert.equal(b.el('milestone').textContent,'Cancelled');
 assert.equal(b.el('download-receipt').hidden,true);
});
