import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {analyzeCausalModel,verifyCausalReport,createCausalReview} from '../src/causal-reasoning.mjs';
const root=(id,probabilityTrueBps)=>({id,kind:'root',probabilityTrueBps});
const mech=(id,parents,table)=>({id,kind:'mechanism',parents,table});
const a=(id,value)=>({id,value});
const q=(n,d=1)=>({numerator:String(n),denominator:String(d)});
const confounded=()=>({nodes:[root('U',5000),mech('X',['U'],[false,true]),mech('Y',['U'],[false,true])],evidence:[a('X',true)],interventions:[a('X',false)],target:'Y'});
const open=(opts={})=>createCausalReview({mode:'offline-review',scope:{actor:'owner',tenant:'local'},...opts});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('confounding separates observation, intervention and individual counterfactual',()=>{
 const p=confounded(),r=analyzeCausalModel(p);
 assert.deepEqual(r.evidenceProbability,q(1,2));assert.deepEqual(r.observationalConditional,q(1));
 assert.deepEqual(r.interventionalProbability,q(1,2));assert.deepEqual(r.counterfactualConditional,q(1));
 assert.deepEqual(r.unconditionalEffect,q(0));assert.deepEqual(r.conditionalEffect,q(0));
 assert.equal(r.assumptions.causalityEstablishedFromData,false);assert.equal(verifyCausalReport(p,r),true);
});
test('root intervention propagates through a mediator while retaining factual evidence',()=>{
 const p={nodes:[root('X',2500),mech('M',['X'],[false,true]),mech('Y',['M'],[false,true])],evidence:[a('X',false)],interventions:[a('X',true)],target:'Y'};
 const r=analyzeCausalModel(p);assert.deepEqual(r.factualProbability,q(1,4));assert.deepEqual(r.evidenceProbability,q(3,4));
 assert.deepEqual(r.observationalConditional,q(0));assert.deepEqual(r.interventionalProbability,q(1));assert.deepEqual(r.counterfactualConditional,q(1));
 assert.deepEqual(r.unconditionalEffect,q(3,4));assert.deepEqual(r.conditionalEffect,q(1));
});
test('abduction uses weighted factual worlds rather than post-intervention conditioning',()=>{
 const p={nodes:[root('A',2500),root('B',5000),mech('C',['A','B'],[false,true,true,false])],evidence:[a('C',true)],interventions:[a('A',false)],target:'C'};
 const r=analyzeCausalModel(p);
 assert.deepEqual(r.evidenceProbability,q(1,2));assert.deepEqual(r.counterfactualConditional,q(3,4));assert.deepEqual(r.interventionalProbability,q(1,2));assert.deepEqual(r.conditionalEffect,q(-1,4));
});
test('impossible evidence abstains from conditional claims but preserves unconditional effects',()=>{
 const p={nodes:[root('X',0)],evidence:[a('X',true)],interventions:[a('X',true)],target:'X'};
 const r=analyzeCausalModel(p);assert.equal(r.evidenceState,'impossible_under_model');assert.equal(r.observationalConditional,null);assert.equal(r.counterfactualConditional,null);assert.equal(r.conditionalEffect,null);assert.deepEqual(r.interventionalProbability,q(1));
});
test('maximum root worlds preserve exact rational weights and JSON roundtrip',()=>{
 const nodes=Array.from({length:8},(_,i)=>root('R'+i,1));
 nodes.push(mech('L',['R0','R1','R2','R3'],Array.from({length:16},(_,i)=>i===15)),mech('H',['R4','R5','R6','R7'],Array.from({length:16},(_,i)=>i===15)),mech('Y',['L','H'],[false,false,false,true]));
 const p={nodes,evidence:[],interventions:[a('R0',true)],target:'Y'},r=analyzeCausalModel(p);
 assert.equal(r.rootWorlds,256);assert.deepEqual(r.factualProbability,q(1,'100000000000000000000000000000000'));assert.deepEqual(r.interventionalProbability,q(1,'10000000000000000000000000000'));
 assert.equal(verifyCausalReport(p,JSON.parse(JSON.stringify(r))),true);
 assert.deepEqual(analyzeCausalModel({...p,nodes:[...nodes].reverse()}),r);
});
test('truth table respects explicit ordered parents and simultaneous overrides',()=>{
 const p={nodes:[root('A',0),root('B',0),mech('Y',['B','A'],[false,true,false,false])],evidence:[],interventions:[a('A',false),a('B',true)],target:'Y'};
 assert.deepEqual(analyzeCausalModel(p).interventionalProbability,q(1));
 assert.deepEqual(analyzeCausalModel({...p,interventions:[...p.interventions].reverse()}),analyzeCausalModel(p));
});
test('cycles, unknown references, invalid tables and conflicting assignments deny',()=>{
 const bad=[
  p=>p.nodes[1].parents=['Y']&& (p.nodes[2].parents=['X']),
  p=>p.nodes[1].parents=['missing'],
  p=>p.nodes[1].table=[true],
  p=>p.nodes[0].probabilityTrueBps=10001,
  p=>p.interventions.push(a('X',true)),
  p=>p.evidence.push(a('missing',true)),
  p=>p.target='missing',
  p=>p.nodes.push(root('U',1)),
  p=>p.nodes[1].table[0]=1,
  p=>p.nodes[1].code='execute'
 ];
 for(const mutate of bad){const p=confounded();mutate(p);assert.throws(()=>analyzeCausalModel(p),/CAUSAL_/);}
});
test('exact review, tamper denial, one-use, expiry and cancellation',()=>{
 assert.throws(()=>createCausalReview(),/LOCKED/);
 const r=open(),input=confounded(),p=r.prepare(input);input.nodes[0].probabilityTrueBps=1;
 assert.throws(()=>r.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=r.execute(approve(p));assert.equal(done.state,'completed');assert.equal(r.verifyReceipt(done.result),true);
 assert.throws(()=>r.execute(approve(p)),/INACTIVE/);
 const fake=structuredClone(done.result);fake.report.counterfactualConditional=q(0);const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');assert.equal(r.verifyReceipt(fake),false);
 let t=1000;const x=open({clock:()=>t}),z=x.prepare(confounded());t+=300000;assert.throws(()=>x.execute(approve(z)),/INACTIVE/);
 const y=open(),k=y.prepare(confounded());y.cancel();assert.throws(()=>y.execute(approve(k)),/INACTIVE/);
});
