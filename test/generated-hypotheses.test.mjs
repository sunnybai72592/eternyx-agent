import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {generateHypotheses,verifyGeneratedHypotheses,createGeneratedHypothesisReview} from '../src/generated-hypotheses.mjs';
const trend=()=>({observations:Array.from({length:24},(_,i)=>i*7-20),fitEnd:10,validationStart:17});
const open=(opts={})=>createGeneratedHypothesisReview({mode:'offline-review',scope:{actor:'owner',tenant:'local'},...opts});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('learns exact new drift coefficient from fit data and validates it',()=>{
 const p=trend(),r=generateHypotheses(p);
 assert.deepEqual(r.selected,{lag:1,offset:7});
 assert.equal(r.disposition,'candidate_for_manual_review');assert.equal(r.validation.candidate.totalAbsoluteError,0);
 assert.equal(r.candidateNextPrediction,148);assert.equal(r.promoted,false);assert.equal(verifyGeneratedHypotheses(p,r),true);
});
test('discovers periodic lag from repeating evidence',()=>{
 const p={observations:Array.from({length:24},(_,i)=>[2,9,-4][i%3]),fitEnd:10,validationStart:17};
 const r=generateHypotheses(p);
 assert.deepEqual(r.selected,{lag:3,offset:0});assert.equal(r.candidateNextPrediction,2);assert.equal(r.validation.candidate.totalAbsoluteError,0);
});
test('fit parameters unchanged by later data; candidate selection independent of validation',()=>{
 const p=trend(),a=generateHypotheses(p),q=structuredClone(p);q.observations.fill(q.observations[16],17);
 const b=generateHypotheses(q);
 assert.deepEqual(b.candidates,a.candidates);assert.equal(b.fitHash,a.fitHash);assert.deepEqual(b.calibration,a.calibration);assert.deepEqual(b.selected,a.selected);
 assert.equal(b.disposition,'hold_validation_failed');assert.equal(b.candidateNextPrediction,null);
 q.observations.fill(-50,10,17);
 const c=generateHypotheses(q);assert.deepEqual(c.candidates,a.candidates);assert.equal(c.fitHash,a.fitHash);
});
test('perfect baseline abstains and never searches validation for alternatives',()=>{
 const p={observations:Array(24).fill(5),fitEnd:10,validationStart:17},r=generateHypotheses(p);
 assert.equal(r.selected,null);assert.equal(r.validation.candidate,null);assert.equal(r.disposition,'hold_no_calibration_improvement');
});
test('bounded candidate space, unique tuples, prefix-only evidence and JSON roundtrip',()=>{
 const p={observations:Array.from({length:128},(_,i)=>i%3===0?-1000000:i%3===1?1000000:0),fitEnd:60,validationStart:96},r=generateHypotheses(p);
 assert.ok(r.candidates.length<=17);assert.equal(new Set(r.candidates.map(c=>JSON.stringify(c))).size,r.candidates.length);
 for(const s of [r.calibration.baseline,...r.calibration.candidates,r.validation.baseline,...(r.validation.candidate?[r.validation.candidate]:[])]){
  for(const e of s.evidence){assert.equal(e.prediction,Math.max(-1000000,Math.min(1000000,p.observations[e.index-s.rule.lag]+s.rule.offset))||0);assert.equal(e.absoluteError,Math.abs(e.prediction-e.actual));}
 }
 assert.equal(verifyGeneratedHypotheses(p,JSON.parse(JSON.stringify(r))),true);
});
test('invalid partitions, malformed series and executable rule input denied',()=>{
 for(const edit of [p=>p.fitEnd=7,p=>p.validationStart=p.fitEnd+3,p=>p.validationStart=21,p=>p.observations[0]=NaN,p=>delete p.observations[0],p=>p.observations[0]=-0,p=>p.observations[0]=1000001,p=>p.rules=['code'],p=>p.observations=Array(129).fill(0)]){
  const p=trend();edit(p);assert.throws(()=>generateHypotheses(p),/GENERATION_INVALID_/);
 }
});
test('exact one-use approval, tamper denial and locked promotion',()=>{
 assert.throws(()=>createGeneratedHypothesisReview(),/LOCKED/);
 const r=open(),p=r.prepare(trend());assert.throws(()=>r.execute({...approval(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=r.execute(approval(p));assert.equal(done.state,'completed');assert.equal(r.verifyReceipt(done.result),true);assert.throws(()=>r.execute(approval(p)),/INACTIVE/);assert.throws(()=>r.promote(),/PROMOTION_LOCKED/);
 const fake=structuredClone(done.result);fake.report.candidateNextPrediction=1;const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');assert.equal(r.verifyReceipt(fake),false);
});
test('expiry and cancellation prohibit execution',()=>{
 let t=1000;const r=open({clock:()=>t}),p=r.prepare(trend());t+=300000;assert.throws(()=>r.execute(approval(p)),/INACTIVE/);assert.equal(r.inspect().state,'expired');
 const s=open(),q=s.prepare(trend());s.cancel();assert.throws(()=>s.execute(approval(q)),/INACTIVE/);
});
