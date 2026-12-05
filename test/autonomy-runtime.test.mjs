import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAutonomyRuntime} from '../src/autonomy-runtime.mjs';
import {createPrincipalAuthority} from '../src/principal.mjs';
import {openCostLedger,MICRO} from '../src/cost-ledger.mjs';
import {openAuditChain} from '../src/audit-chain.mjs';
const key=Buffer.from('d'.repeat(32));
const uuid='11111111-2222-4333-8444-555555555555';
const contract=(o={})=>({mission_id:uuid,objective:'Delegate reconciliation',owner_id:'alice',autonomy_level:3,execution_mode:'preauthorized',authorized_tools:['math.sum'],authorized_resources:['local-compute'],constraints:{maximum_cost_usd:1,maximum_parallel_workers:4,production_access:false,external_transactions:false},approval_required:false,verification_required:true,checkpointing_enabled:false,status:'approved',...o});
const plan=()=>[{id:'p1',objective:'Sum a',tasks:[{id:'t1',tool:'math.sum',input:{values:[1,2]}}]},{id:'p2',objective:'Sum b',tasks:[{id:'t2',tool:'math.sum',input:{values:[3,4]}}]}];
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-autonomy-'));
 const authority=createPrincipalAuthority({key});
 const runtime=createAutonomyRuntime({key,authority:undefined,audit:undefined,ledger:undefined});
 t.after(()=>{runtime.close();authority.close();rmSync(dir,{recursive:true,force:true});});
 const token=(role='manager',tenant='acme',sub='alice')=>authority.issue({sub,tenant,role,ttlMs:60000}).token;
 return {runtime,authority,token};
}
test('a delegation below L3 is denied',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.submit(f.token('specialist'),contract({autonomy_level:2,execution_mode:'bounded'}),plan()),/AUTONOMY_DENIED/);
});
test('a role without the workforce capability cannot delegate',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.submit(f.token('specialist'),contract({autonomy_level:3}),plan()),/DELEGATION_DENIED/);
});
test('a tool outside the contract is denied',t=>{
 const f=fixture(t);
 const p=plan();p[0].tasks[0].tool='text.stats';p[0].tasks[0].input={text:'hi'};
 assert.throws(()=>f.runtime.submit(f.token(),contract(),p),/TOOL_NOT_AUTHORIZED/);
});
test('an approved delegation runs and verifies every receipt',async t=>{
 const f=fixture(t);
 const token=f.token();
 const submitted=f.runtime.submit(token,contract(),plan());
 assert.equal(submitted.state,'awaiting_review');
 f.runtime.approve(token,submitted.id,submitted.reviewHash);
 const run=await f.runtime.execute(token,submitted.id,submitted.reviewHash);
 assert.equal(run.state,'completed');
 assert.equal(run.parts.length,2);
 for(const part of run.parts){
  assert.equal(part.state,'verified');
  assert.equal(part.receipts[0].status,'verified');
 }
});
test('an unapproved delegation does not run',async t=>{
 const f=fixture(t);
 const token=f.token();
 const submitted=f.runtime.submit(token,contract(),plan());
 await assert.rejects(()=>f.runtime.execute(token,submitted.id,submitted.reviewHash),/DELEGATION_INACTIVE/);
});
test('another tenant cannot execute the delegation',async t=>{
 const f=fixture(t);
 const token=f.token();
 const submitted=f.runtime.submit(token,contract(),plan());
 f.runtime.approve(token,submitted.id,submitted.reviewHash);
 await assert.rejects(()=>f.runtime.execute(f.token('manager','other'),submitted.id,submitted.reviewHash),/DELEGATION_DENIED/);
});
test('the parallelism limit is respected',async t=>{
 const f=fixture(t);
 const token=f.token();
 const many=Array.from({length:6},(_,i)=>({id:'p'+i,objective:'Sum '+i,tasks:[{id:'t'+i,tool:'math.sum',input:{values:[i]}}]}));
 const submitted=f.runtime.submit(token,contract({constraints:{maximum_cost_usd:1,maximum_parallel_workers:2,production_access:false,external_transactions:false}}),many);
 f.runtime.approve(token,submitted.id,submitted.reviewHash);
 const run=await f.runtime.execute(token,submitted.id,submitted.reviewHash);
 assert.equal(run.parallel,2);
 assert.equal(run.parts.length,6);
});
test('a delegation without a review hash match does not run',async t=>{
 const f=fixture(t);
 const token=f.token();
 const submitted=f.runtime.submit(token,contract(),plan());
 f.runtime.approve(token,submitted.id,submitted.reviewHash);
 await assert.rejects(()=>f.runtime.execute(token,submitted.id,'0'.repeat(64)),/REVIEW_MISMATCH/);
});
test('a duplicate delegation id is denied',t=>{
 const f=fixture(t);
 const token=f.token();
 const p=plan();p[1].id='p1';
 assert.throws(()=>f.runtime.submit(token,contract(),p),/INVALID_DELEGATION_PLAN/);
});
test('an empty plan is denied',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.submit(f.token(),contract(),[]),/INVALID_DELEGATION_PLAN/);
});
test('a closed runtime refuses to verify',t=>{
 const f=fixture(t);
 f.runtime.close();
 assert.throws(()=>f.runtime.submit(f.token(),contract(),plan()),/AUTONOMY_CLOSED/);
});

test('the delegation budget is reserved before the workers start and settled after',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'eternyx-autonomy-ledger-'));
 const ledger=openCostLedger(join(dir,'ledger.sqlite'));
 const authority=createPrincipalAuthority({key});
 const runtime=createAutonomyRuntime({key,authority,ledger});
 t.after(()=>{runtime.close();authority.close();ledger.close();rmSync(dir,{recursive:true,force:true});});
 const token=authority.issue({sub:'alice',tenant:'acme',role:'manager',ttlMs:60000}).token;
 const submitted=runtime.submit(token,contract(),plan());
 runtime.approve(token,submitted.id,submitted.reviewHash);
 const run=await runtime.execute(token,submitted.id,submitted.reviewHash);
 assert.equal(run.state,'completed');
 const state=ledger.state({actor:'alice',tenant:'acme'},contract().mission_id);
 assert.equal(state.ceilingMicro,1*MICRO);
 assert.equal(state.reservedMicro,0);
});
test('a delegation above the mission ceiling is denied',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'eternyx-autonomy-limit-'));
 const ledger=openCostLedger(join(dir,'ledger.sqlite'));
 const authority=createPrincipalAuthority({key});
 const runtime=createAutonomyRuntime({key,authority,ledger});
 t.after(()=>{runtime.close();authority.close();ledger.close();rmSync(dir,{recursive:true,force:true});});
 const token=authority.issue({sub:'alice',tenant:'acme',role:'manager',ttlMs:60000}).token;
 // The mission already spent its whole budget on an earlier delegation.
 ledger.openMission({actor:'alice',tenant:'acme'},contract().mission_id,1*MICRO);
 ledger.reserve({actor:'alice',tenant:'acme'},contract().mission_id,1*MICRO);
 const submitted=runtime.submit(token,contract(),plan());
 runtime.approve(token,submitted.id,submitted.reviewHash);
 await assert.rejects(()=>runtime.execute(token,submitted.id,submitted.reviewHash),/COST_LIMIT_EXCEEDED/);
});
test('the delegation is recorded in the audit chain',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'eternyx-autonomy-audit-'));
 const audit=openAuditChain(join(dir,'audit.sqlite'),{key});
 const authority=createPrincipalAuthority({key});
 const runtime=createAutonomyRuntime({key,authority,audit});
 t.after(()=>{runtime.close();authority.close();audit.close();rmSync(dir,{recursive:true,force:true});});
 const token=authority.issue({sub:'alice',tenant:'acme',role:'manager',ttlMs:60000}).token;
 const submitted=runtime.submit(token,contract(),plan());
 runtime.approve(token,submitted.id,submitted.reviewHash);
 await runtime.execute(token,submitted.id,submitted.reviewHash);
 const events=audit.entries({actor:'alice',tenant:'acme'}).map(e=>e.event);
 assert.ok(events.includes('delegation.submitted'));
 assert.ok(events.includes('delegation.started'));
 assert.ok(events.includes('delegation.completed'));
 assert.equal(audit.verify().valid,true);
});
