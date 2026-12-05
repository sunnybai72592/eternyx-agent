import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createGovernedRuntime} from '../src/governed-runtime.mjs';
import {defineCommand} from '../src/execution-runtime.mjs';
const key=Buffer.from('g'.repeat(32));
const uuid='11111111-2222-4333-8444-555555555555';
const contract=(o={})=>({mission_id:uuid,objective:'Reconcile ledger',owner_id:'alice',autonomy_level:2,execution_mode:'bounded',authorized_tools:['math.sum'],authorized_resources:['local-compute'],constraints:{maximum_cost_usd:1,maximum_parallel_workers:1,production_access:false,external_transactions:false},approval_required:true,verification_required:true,checkpointing_enabled:false,status:'planned',...o});
const mission=()=>({objective:'Calculate',tasks:[{id:'a',tool:'math.sum',input:{values:[1,2]}}]});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-governed-'));
 const stores=[];const open=(o={})=>{const g=createGovernedRuntime({key,ledgerPath:join(dir,'ledger.sqlite'),auditPath:join(dir,'audit.sqlite'),...o});stores.push(g);return g;};
 t.after(()=>{for(const g of stores)g.close();rmSync(dir,{recursive:true,force:true});});
 return {open,dir};
}
test('a verified principal can authorize and execute a mission',t=>{
 const f=fixture(t),g=f.open();
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 const auth=g.authorize(token,contract());
 assert.equal(auth.scope.actor,'alice');
 assert.equal(auth.scope.tenant,'acme');
 const r=g.execute(token,contract(),mission());
 assert.equal(r.status,'completed');
 assert.equal(r.receipts[0].output.sum,3);
 assert.equal(r.costUsd,0);
});
test('a forged token cannot execute',t=>{
 const f=fixture(t),g=f.open();
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 const forged=token.split('.').slice(0,2).join('.')+'.'+'A'.repeat(43);
 assert.throws(()=>g.execute(forged,contract(),mission()),/PRINCIPAL_SIGNATURE_INVALID/);
});
test('a token from another tenant cannot execute the owner mission',t=>{
 const f=fixture(t),g=f.open();
 const alice=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 const bob=g.issue({sub:'bob',tenant:'other',role:'operator',ttlMs:60000}).token;
 assert.throws(()=>g.execute(bob,contract(),mission()),/OWNER_MISMATCH/);
 assert.equal(g.execute(alice,contract(),mission()).status,'completed');
});
test('a tool outside the contract is denied',t=>{
 const f=fixture(t),g=f.open();
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 const m=mission();m.tasks[0].tool='text.stats';m.tasks[0].input={text:'hello'};
 assert.throws(()=>g.execute(token,contract(),m),/TOOL_NOT_AUTHORIZED/);
});
test('the cost ceiling is enforced before execution',t=>{
 const f=fixture(t),g=f.open({estimator:()=>5});
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 const c=contract({constraints:{maximum_cost_usd:0.001,maximum_parallel_workers:1,production_access:false,external_transactions:false}});
 assert.throws(()=>g.execute(token,c,mission()),/COST_LIMIT_EXCEEDED/);
});
test('a metered estimator cannot push a mission past its ceiling',t=>{
 const f=fixture(t),g=f.open({estimator:()=>5});
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 assert.throws(()=>g.execute(token,contract(),mission()),/COST_LIMIT_EXCEEDED/);
});
test('the ledger records the reservation and settlement',t=>{
 const f=fixture(t),g=f.open({estimator:()=>0.25});
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 g.execute(token,contract(),mission());
 const state=g.auditState();
 assert.equal(state.valid,true);
 assert.ok(state.entries>=1);
});
test('the audit chain records authorization and completion',t=>{
 const f=fixture(t),g=f.open();
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 g.authorize(token,contract());
 g.execute(token,contract(),mission());
 const entries=g.auditEntries({actor:'alice',tenant:'acme'});
 assert.deepEqual(entries.map(e=>e.event).sort(),['mission.authorized','mission.completed']);
 assert.equal(g.auditState().valid,true);
});
test('another tenant sees no audit entries',t=>{
 const f=fixture(t),g=f.open();
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 g.execute(token,contract(),mission());
 assert.equal(g.auditEntries({actor:'alice',tenant:'other'}).length,0);
});
test('an observer cannot submit a mission',t=>{
 const f=fixture(t),g=f.open();
 const token=g.issue({sub:'alice',tenant:'acme',role:'observer',ttlMs:60000}).token;
 assert.throws(()=>g.execute(token,contract({autonomy_level:0}),mission()),/CAPABILITY_DENIED/);
});
test('a mission outside the principal autonomy level is denied',t=>{
 const f=fixture(t),g=f.open();
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 assert.throws(()=>g.execute(token,contract({autonomy_level:4,execution_mode:'delegated'}),mission()),/AUTONOMY_DENIED/);
});

test('the runtime exposes a connector transport bound to its own authority',async t=>{
 const f=fixture(t);
 const calls=[];
 const g=f.open({origins:[{id:'local',origin:'http://127.0.0.1:9931',paths:['/api/values']}],fetchImpl:async request=>{calls.push(request);return new Response(JSON.stringify({value:7}),{status:200,headers:{'content-type':'application/json'}});}});
 const token=g.issue({sub:'alice',tenant:'acme',role:'specialist',ttlMs:60000}).token;
 const run=g.connectors.prepare({token,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 const done=await g.connectors.execute({token,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash});
 assert.equal(done.state,'completed');
 assert.equal(done.result.payload.value,7);
 assert.equal(calls.length,1);
 const events=g.auditEntries({actor:'alice',tenant:'acme'}).map(e=>e.event);
 assert.ok(events.includes('connector.requested'));
 assert.ok(events.includes('connector.completed'));
 assert.equal(g.auditState().valid,true);
});
test('a connector call is refused without the connect capability',t=>{
 const f=fixture(t);
 const g=f.open({origins:[{id:'local',origin:'http://127.0.0.1:9932',paths:['/api/values']}],fetchImpl:async()=>new Response('{}')});
 const token=g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 assert.throws(()=>g.connectors.prepare({token,connectorId:'local',method:'POST',path:'/api/values',body:{a:1}}),/CAPABILITY_DENIED/);
});
test('the runtime exposes an execution plane bound to its own authority',async t=>{
 const f=fixture(t);
 const root=join(f.dir,'root');mkdirSync(root,{mode:0o700});writeFileSync(join(root,'marker.txt'),'alpha\n');
 const commands=[defineCommand({id:'count',program:process.execPath,args:['-e','const fs=require("node:fs");process.stdout.write(String(fs.readFileSync(process.argv[1],"utf8").split("\\n").filter(Boolean).length))',''],inputs:[{name:'file',at:2,pattern:'^[A-Za-z0-9_.-]{1,64}$',path:true}],cost_micro:100,micro_per_kib:10,max_output_bytes:8192,timeout_ms:5000})];
 const g=f.open({commands,root});
 const token=g.issue({sub:'alice',tenant:'acme',role:'manager',ttlMs:60000}).token;
 const c=contract({authorized_tools:['shell.count'],owner_id:'alice'});
 const prepared=g.execution.prepare({token,contract:c,commandId:'count',inputs:{file:'marker.txt'}});
 assert.equal(prepared.state,'awaiting_review');
 const done=await g.execution.execute({token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 assert.equal(done.state,'completed');
 assert.equal(done.receipt.stdout,'1');
 assert.equal(g.execution.verify({token,id:prepared.id,receipt:done.receipt}),true);
 const events=g.auditEntries({actor:'alice',tenant:'acme'}).map(e=>e.event);
 assert.ok(events.includes('execution.requested'));
 assert.ok(events.includes('execution.completed'));
 assert.equal(g.auditState().valid,true);
});
test('a command outside the contract is refused by the execution plane',t=>{
 const f=fixture(t);
 const root=join(f.dir,'root');mkdirSync(root,{mode:0o700});
 const commands=[defineCommand({id:'count',program:process.execPath,args:['-e','process.stdout.write("1")'],cost_micro:0,micro_per_kib:0,max_output_bytes:8192,timeout_ms:5000})];
 const g=f.open({commands,root});
 const token=g.issue({sub:'alice',tenant:'acme',role:'manager',ttlMs:60000}).token;
 assert.throws(()=>g.execution.prepare({token,contract:contract({authorized_tools:['math.sum']}),commandId:'count'}),/TOOL_NOT_AUTHORIZED/);
});
test('a principal without the shell capability cannot use the execution plane',t=>{
 const f=fixture(t);
 const root=join(f.dir,'root');mkdirSync(root,{mode:0o700});
 const commands=[defineCommand({id:'count',program:process.execPath,args:['-e','process.stdout.write("1")'],cost_micro:0,micro_per_kib:0,max_output_bytes:8192,timeout_ms:5000})];
 const g=f.open({commands,root});
 const token=g.issue({sub:'alice',tenant:'acme',role:'specialist',ttlMs:60000}).token;
 assert.throws(()=>g.execution.prepare({token,contract:contract({authorized_tools:['shell.count']}),commandId:'count'}),/CAPABILITY_DENIED/);
});
