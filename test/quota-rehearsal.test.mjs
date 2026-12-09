import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Worker} from 'node:worker_threads';
import {openQuotaRehearsal,LIMITS} from '../src/quota-rehearsal.mjs';

const agent={product:'agent',tenant:'synthetic-tenant',actor:'synthetic-agent'};
const universe={product:'universe',tenant:'synthetic-other',actor:'synthetic-universe'};
const envelope=()=>JSON.parse(readFileSync(new URL('./fixtures/openrouter-mock-v1.json',import.meta.url),'utf8')).envelope;
const request=requestId=>({requestId,maxCostMicroUsd:0});
const DAY=86400000,MIN=60000;
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-quota-')),path=join(dir,'quota.sqlite');
 let time=2*DAY;const stores=[];
 function open(){const s=openQuotaRehearsal(path,{mode:'offline-rehearsal',clock:()=>time});stores.push(s);return s}
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true})});
 return {path,open,advance:ms=>{time+=ms},time:()=>time};
}
function complete(s,scope,id){s.reserve(scope,request(id));return s.finish(scope,id,envelope())}

test('only offline mode, known product labels and exactly zero ceilings are accepted',t=>{
 const f=fixture(t),s=f.open();
 assert.deepEqual(LIMITS,{day:40,minute:10,concurrent:1,spendMicroUsd:0});
 assert.throws(()=>openQuotaRehearsal(f.path,{mode:'live',clock:Date.now}),/QUOTA_CONFIG_DENIED/);
 for(const amount of [1,-1,null,'0'])assert.throws(()=>s.reserve(agent,{requestId:'r',maxCostMicroUsd:amount}),/QUOTA_ZERO_SPEND_ONLY/);
 assert.throws(()=>s.reserve({...agent,product:'other'},request('r')),/QUOTA_SCOPE_DENIED/);
 assert.equal(s.status().day,0);
});

test('reservation is durable, cost unknown until synthetic settlement, no dispatch authority',t=>{
 const f=fixture(t),s=f.open();
 const r=s.reserve(agent,request('r'));
 assert.equal(r.state,'reserved');assert.equal(r.costMicroUsd,null);assert.equal(r.externalDispatch,false);
 s.close();const reopened=f.open();
 assert.deepEqual(reopened.inspect(agent,'r'),r);
 assert.equal(reopened.finish(agent,'r',envelope()).costMicroUsd,0);
 assert.deepEqual(reopened.history(agent,'r').map(x=>x.kind),['reserved','settled']);
 assert.equal(reopened.status().day,1);
 assert.throws(()=>reopened.finish(agent,'r',envelope()),/QUOTA_NOT_RESERVED/);
});

test('global deduplication and one active slot span both product scopes and connections',t=>{
 const f=fixture(t),a=f.open(),b=f.open();
 a.reserve(agent,request('one'));
 assert.throws(()=>b.reserve(universe,request('one')),/QUOTA_DUPLICATE_REQUEST/);
 assert.throws(()=>b.reserve(universe,request('two')),/QUOTA_CONCURRENCY_LIMIT/);
 a.finish(agent,'one',envelope());
 assert.throws(()=>b.reserve(universe,request('one')),/QUOTA_DUPLICATE_REQUEST/);
 complete(b,universe,'two');
 assert.equal(a.status().day,2);
});

test('rolling minute boundary counts all admitted attempts across both products',t=>{
 const f=fixture(t),a=f.open(),b=f.open();
 for(let i=0;i<10;i++)complete(i%2?a:b,i%2?agent:universe,'r'+i);
 assert.throws(()=>a.reserve(agent,request('blocked')),/QUOTA_MINUTE_LIMIT/);
 f.advance(MIN-1);assert.throws(()=>b.reserve(universe,request('blocked')),/QUOTA_MINUTE_LIMIT/);
 f.advance(1);complete(b,universe,'blocked');
 assert.equal(a.status().minute,1);assert.equal(a.status().day,11);
});

test('rolling daily cap is global and expires only at the rolling 24-hour boundary',t=>{
 const f=fixture(t),s=f.open();
 for(let group=0;group<4;group++){
  if(group)f.advance(MIN);
  for(let i=0;i<10;i++)complete(s,i%2?agent:universe,'r'+group+'-'+i);
 }
 f.advance(MIN);
 assert.throws(()=>s.reserve(agent,request('next')),/QUOTA_DAY_LIMIT/);
 f.advance(DAY-4*MIN-1);
 assert.throws(()=>s.reserve(agent,request('next')),/QUOTA_DAY_LIMIT/);
 f.advance(1);complete(s,agent,'next');
 assert.equal(s.status().day,31);
});

test('positive, missing or rejected provider usage creates persistent global uncertainty',t=>{
 const f=fixture(t),s=f.open(),e=envelope(),data=JSON.parse(e.body);
 s.reserve(agent,request('r'));data.usage.cost=0.00001;
 const r=s.finish(agent,'r',{...e,body:JSON.stringify(data)});
 assert.equal(r.state,'uncertain');assert.equal(r.costMicroUsd,null);
 s.close();f.advance(DAY+1);const b=f.open();
 assert.equal(b.status().uncertain,1);
 assert.throws(()=>b.reserve(universe,request('next')),/QUOTA_RECONCILIATION_REQUIRED/);
 assert.throws(()=>b.reconcileSynthetic(agent,'r',{resolution:'assume-free',evidenceId:'x'}),/QUOTA_RECONCILIATION_DENIED/);
 assert.equal(b.reconcileSynthetic(agent,'r',{resolution:'synthetic-no-dispatch',evidenceId:'review-1'}).state,'reconciled');
 complete(b,universe,'next');
 assert.throws(()=>b.reserve(agent,request('r')),/QUOTA_DUPLICATE_REQUEST/);
});

test('failure and operator reconciliation never refund the attempt quota',t=>{
 const f=fixture(t),s=f.open(),e=envelope();
 s.reserve(agent,request('r'));
 assert.equal(s.finish(agent,'r',{...e,status:429}).state,'uncertain');
 s.reconcileSynthetic(agent,'r',{resolution:'synthetic-no-dispatch',evidenceId:'e1'});
 assert.equal(s.status().day,1);assert.equal(s.status().minute,1);
 assert.deepEqual(s.history(agent,'r').map(x=>x.kind),['reserved','uncertain','reconciled']);
 assert.throws(()=>s.reconcileSynthetic(agent,'r',{resolution:'synthetic-no-dispatch',evidenceId:'e2'}),/QUOTA_NOT_UNCERTAIN/);
});

test('interrupted reservations survive reopen and explicit recovery becomes uncertain',t=>{
 const f=fixture(t),s=f.open();
 s.reserve(agent,request('crash'));s.close();f.advance(DAY+1);
 const b=f.open();
 assert.throws(()=>b.reserve(universe,request('new')),/QUOTA_CONCURRENCY_LIMIT/);
 assert.equal(b.recoverInterrupted().recovered,1);assert.equal(b.recoverInterrupted().recovered,0);
 assert.equal(b.inspect(agent,'crash').costMicroUsd,null);
 assert.throws(()=>b.reserve(universe,request('new')),/QUOTA_RECONCILIATION_REQUIRED/);
});

test('ownership boundaries, backward clock and foreign database fail closed',t=>{
 const f=fixture(t),s=f.open();
 s.reserve(agent,request('r'));
 assert.equal(s.inspect(universe,'r'),null);assert.deepEqual(s.history(universe,'r'),[]);
 assert.throws(()=>s.finish(universe,'r',envelope()),/QUOTA_NOT_RESERVED/);
 s.finish(agent,'r',envelope());f.advance(-1);
 assert.throws(()=>s.reserve(agent,request('clock')),/QUOTA_CLOCK_DENIED/);
 const foreign=join(f.path,'..','foreign.sqlite'),db=new DatabaseSync(foreign);
 db.exec('CREATE TABLE unrelated(x INTEGER)');db.close();
 assert.throws(()=>openQuotaRehearsal(foreign,{mode:'offline-rehearsal',clock:Date.now}),/QUOTA_FOREIGN_DATABASE/);
});

test('two simultaneous worker connections cannot both reserve the one global slot',async t=>{
 const f=fixture(t),s=f.open();
 const moduleUrl=new URL('../src/quota-rehearsal.mjs',import.meta.url).href;
 const source='import {parentPort,workerData} from "node:worker_threads"; const {openQuotaRehearsal}=await import(workerData.moduleUrl); const s=openQuotaRehearsal(workerData.path,{mode:"offline-rehearsal",clock:()=>workerData.time}); parentPort.once("message",()=>{try{s.reserve(workerData.scope,{requestId:workerData.id,maxCostMicroUsd:0});parentPort.postMessage("reserved")}catch(e){parentPort.postMessage(e.message)}finally{s.close()}}); parentPort.postMessage("ready");';
 const workers=[agent,universe].map((scope,i)=>new Worker(new URL('data:text/javascript,'+encodeURIComponent(source)),{workerData:{moduleUrl,path:f.path,time:f.time(),scope,id:'worker-'+i}}));
 t.after(async()=>{await Promise.all(workers.map(w=>w.terminate()))});
 const wait=w=>new Promise((resolve,reject)=>{w.once('message',resolve);w.once('error',reject)});
 assert.deepEqual(await Promise.all(workers.map(wait)),['ready','ready']);
 const results=workers.map(wait);workers.forEach(w=>w.postMessage('go'));
 assert.deepEqual((await Promise.all(results)).sort(),['QUOTA_CONCURRENCY_LIMIT','reserved']);
 assert.equal(s.status().active,1);assert.equal(s.status().day,1);
});
