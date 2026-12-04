import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {evaluateHypotheses,verifyHypothesisReport,createHypothesisReview} from '../src/adaptive-hypothesis.mjs';
const trend=()=>({observations:Array.from({length:12},(_,i)=>i*3),validationStart:8});
const open=(opts={})=>createHypothesisReview({mode:'offline-review',scope:{actor:'owner',tenant:'local'},...opts});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('linear observations select trend using calibration and pass walk-forward validation',()=>{
 const p=trend(),r=evaluateHypotheses(p);
 assert.equal(r.selectedCandidate,'trend');assert.equal(r.disposition,'candidate_for_manual_review');
 assert.equal(r.validation.baseline.totalAbsoluteError,12);assert.equal(r.validation.candidate.totalAbsoluteError,0);
 assert.equal(r.candidateNextPrediction,36);assert.equal(r.baselineNextPrediction,33);
 assert.equal(r.promoted,false);assert.equal(r.externalActions,false);assert.equal(verifyHypothesisReport(p,r),true);
});
test('regime change rejects selected candidate instead of selecting from validation',()=>{
 const p=trend(),a=evaluateHypotheses(p);p.observations.fill(21,8);
 const b=evaluateHypotheses(p);assert.equal(b.selectedCandidate,a.selectedCandidate);
 assert.deepEqual(b.calibration,a.calibration);assert.equal(b.disposition,'hold_validation_failed');
 assert.equal(b.validation.baseline.totalAbsoluteError,0);assert.equal(b.candidateNextPrediction,null);
});
test('perfect baseline and tied alternatives never promote a candidate',()=>{
 const r=evaluateHypotheses({observations:Array(12).fill(-8),validationStart:8});
 assert.equal(r.selectedCandidate,null);assert.equal(r.disposition,'hold_no_calibration_improvement');
 assert.equal(r.validation.candidate,null);assert.equal(r.baselineNextPrediction,-8);
});
test('each prediction is reconstructed from only earlier observations',()=>{
 const p=trend(),r=evaluateHypotheses(p);
 const a=p.observations;
 for(const s of [...r.calibration,r.validation.baseline,r.validation.candidate]){
  let sum=0,max=0;
  for(const e of s.evidence){
   const h=a.slice(e.index-3,e.index),[x,y,z]=h;
   const expected={last:z,mean3:Math.round((x+y+z)/3)||0,median3:[...h].sort((m,n)=>m-n)[1],trend:Math.max(-1000000,Math.min(1000000,2*z-y))}[s.rule];
   assert.equal(e.prediction,expected);assert.equal(e.actual,a[e.index]);assert.equal(e.absoluteError,Math.abs(expected-a[e.index]));
   sum+=e.absoluteError;max=Math.max(max,e.absoluteError);
  }
  assert.equal(s.totalAbsoluteError,sum);assert.equal(s.maxAbsoluteError,max);
 }
});
test('largest allowed series remains bounded and deterministic including signed extremes',()=>{
 const p={observations:Array.from({length:128},(_,i)=>i%2?-1000000:1000000),validationStart:96};
 const r=evaluateHypotheses(p);assert.deepEqual(r,evaluateHypotheses(p));
 assert.equal(r.calibration[0].count,93);assert.equal(r.validation.baseline.count,32);
 for(const s of r.calibration)assert.ok(s.evidence.every(e=>Math.abs(e.prediction)<=1000000));
});
test('invalid bounds, sparse arrays, unknown input fields and fractional values denied',()=>{
 for(const change of [p=>p.observations.pop(),p=>p.validationStart=9,p=>p.validationStart=7,p=>p.observations[0]=1.5,p=>p.observations[0]=Infinity,p=>p.observations[0]=-0,p=>delete p.observations[0],p=>p.observations[0]=1000001,p=>p.rules=['arbitrary'],p=>p.observations=Array(129).fill(0)]){
  const p=trend();change(p);assert.throws(()=>evaluateHypotheses(p),/HYPOTHESIS_INVALID_/);
 }
});
test('review binds exact data, one-use approval and never permits promotion',()=>{
 assert.throws(()=>createHypothesisReview(),/LOCKED/);
 const r=open(),input=trend(),p=r.prepare(input);input.observations[0]=999;
 assert.throws(()=>r.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=r.execute(approve(p));assert.equal(done.state,'completed');assert.equal(done.result.report.candidateNextPrediction,36);
 assert.throws(()=>r.execute(approve(p)),/INACTIVE/);assert.throws(()=>r.promote(),/PROMOTION_LOCKED/);
 assert.equal(r.verifyReceipt(done.result),true);
});
test('expiry, cancellation and tampered receipt fail closed',()=>{
 let t=1000;const r=open({clock:()=>t}),p=r.prepare(trend());t+=300000;
 assert.throws(()=>r.execute(approve(p)),/INACTIVE/);assert.equal(r.inspect().state,'expired');
 const x=open(),q=x.prepare(trend());x.cancel();assert.throws(()=>x.execute(approve(q)),/INACTIVE/);
 const y=open(),a=y.prepare(trend()),done=y.execute(approve(a)),fake=structuredClone(done.result);
 fake.report.candidateNextPrediction=999;const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 assert.equal(y.verifyReceipt(fake),false);assert.equal(verifyHypothesisReport(trend(),fake.report),false);
});

test('negative-zero rounding is canonical and JSON receipt roundtrip remains verifiable',()=>{
 const input={observations:[-1,0,0,0,-1,0,0,0,-1,0,0,0],validationStart:8};
 const report=evaluateHypotheses(input);
 assert.equal(report.calibration.find(s=>s.rule==='mean3').evidence[0].prediction,0);
 assert.equal(verifyHypothesisReport(input,JSON.parse(JSON.stringify(report))),true);
 const r=open(),p=r.prepare(input),done=r.execute(approve(p));
 assert.equal(r.verifyReceipt(JSON.parse(JSON.stringify(done.result))),true);
});
