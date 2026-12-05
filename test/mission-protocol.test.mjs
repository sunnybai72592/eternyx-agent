import test from 'node:test';
import assert from 'node:assert/strict';
import {validateMissionContract,createMissionGovernor,MICRO} from '../src/mission-protocol.mjs';
const key=Buffer.from('m'.repeat(32));
const uuid='11111111-2222-4333-8444-555555555555';
const contract=(o={})=>({mission_id:uuid,objective:'Reconcile ledger',owner_id:'alice',autonomy_level:2,execution_mode:'bounded',authorized_tools:['math.sum'],authorized_resources:['local-compute'],constraints:{maximum_cost_usd:1,maximum_parallel_workers:1,production_access:false,external_transactions:false},approval_required:true,verification_required:true,checkpointing_enabled:false,status:'planned',...o});
const governor=()=>createMissionGovernor({key});
test('valid contract passes validation',()=>{
 assert.equal(validateMissionContract(contract()),true);
});
test('unknown or missing contract fields are denied',()=>{
 assert.throws(()=>validateMissionContract({...contract(),extra:1}),/INVALID_MISSION_CONTRACT/);
 const c=contract();delete c.status;
 assert.throws(()=>validateMissionContract(c),/INVALID_MISSION_CONTRACT/);
});
test('constraint set is exact',()=>{
 const c=contract();c.constraints={...c.constraints,extra:1};
 assert.throws(()=>validateMissionContract(c),/INVALID_MISSION_CONTRACT/);
});
test('production access below L4 is denied',()=>{
 assert.throws(()=>validateMissionContract(contract({autonomy_level:3,execution_mode:'preauthorized',constraints:{maximum_cost_usd:1,maximum_parallel_workers:1,production_access:true,external_transactions:false}})),/PRODUCTION_ACCESS_DENIED/);
});
test('external transactions below L5 are denied',()=>{
 assert.throws(()=>validateMissionContract(contract({autonomy_level:4,execution_mode:'preauthorized',constraints:{maximum_cost_usd:1,maximum_parallel_workers:1,production_access:true,external_transactions:true}})),/EXTERNAL_TRANSACTION_DENIED/);
});
test('preauthorized mode below L3 is denied',()=>{
 assert.throws(()=>validateMissionContract(contract({autonomy_level:2,execution_mode:'preauthorized'})),/EXECUTION_MODE_DENIED/);
});
test('governor authorizes a matching owner and denies a mismatch',()=>{
 const g=governor();
 const p=g.verify(g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token);
 const auth=g.authorize(p,contract());
 assert.equal(auth.scope.actor,'alice');
 assert.equal(auth.scope.tenant,'acme');
 assert.equal(auth.approvalRequired,true);
 assert.throws(()=>g.authorize(p,contract({owner_id:'bob'})),/OWNER_MISMATCH/);
});
test('autonomy above principal level is denied',()=>{
 const g=governor();
 const p=g.verify(g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token);
 assert.throws(()=>g.authorize(p,contract({autonomy_level:4,execution_mode:'delegated'})),/AUTONOMY_DENIED/);
});
test('parallel worker ceiling follows the principal limit',()=>{
 const g=governor();
 const p=g.verify(g.issue({sub:'alice',tenant:'acme',role:'observer',ttlMs:60000}).token);
 const c=contract({autonomy_level:0,constraints:{maximum_cost_usd:1,maximum_parallel_workers:4,production_access:false,external_transactions:false}});
 assert.throws(()=>g.authorize(p,c),/PARALLEL_LIMIT_DENIED/);
});
test('network tool requires a network capability',()=>{
 const g=governor();
 const p=g.verify(g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token);
 assert.throws(()=>g.authorize(p,contract({authorized_tools:['net.fetch']})),/CAPABILITY_DENIED/);
});
test('delegation requires workforce capability',()=>{
 const g=governor();
 const p=g.verify(g.issue({sub:'alice',tenant:'acme',role:'specialist',ttlMs:60000}).token);
 assert.throws(()=>g.authorize(p,contract({autonomy_level:3,execution_mode:'delegated'})),/DELEGATION_DENIED/);
});
test('cost reservation above the contract ceiling is denied',()=>{
 const g=governor();
 const p=g.verify(g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token);
 assert.throws(()=>g.reserve(p,contract({constraints:{maximum_cost_usd:0.5,maximum_parallel_workers:1,production_access:false,external_transactions:false}}),1),/COST_LIMIT_EXCEEDED/);
 assert.equal(g.reserve(p,contract(),0.25).amountUsd,0.25);
});
test('micro usd conversion is exact',()=>{
 const g=governor();
 const p=g.verify(g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token);
 const r=g.reserve(p,contract(),0.000001);
 assert.equal(Math.round(r.amountUsd*MICRO),1);
 assert.throws(()=>g.reserve(p,contract(),-1),/INVALID_COST_AMOUNT/);
 assert.throws(()=>g.reserve(p,contract(),Number.NaN),/INVALID_COST_AMOUNT/);
});
test('governor records an auditable authorization trail',()=>{
 const g=governor();
 const p=g.verify(g.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token);
 g.authorize(p,contract());
 assert.equal(g.audit().length,1);
 assert.equal(g.audit()[0].event,'authorize');
});
