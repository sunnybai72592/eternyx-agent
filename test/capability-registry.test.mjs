import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openCapabilityRegistry,applyPromotions,CAPABILITIES,LEVELS} from '../src/capability-registry.mjs';

const cli=fileURLToPath(new URL('../src/capability-registry-cli.mjs',import.meta.url));
const scope={actor:'operator',tenant:'local'};

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'eternyx-capability-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function registry(t,overrides={}){
  const dir=fixture(t);
  const r=openCapabilityRegistry(join(dir,'capability.sqlite'),{mode:'offline-review',scope,...overrides});
  t.after(()=>r.close());
  return r;
}
const evidence={reviewId:'review-1',reviewDigest:'b'.repeat(64),checks:[{id:'offline-rehearsal',passed:true}]};
const payload={egressAllowed:false,egressReviewId:null,dailyBudgetMicroUsd:0,allowedOperations:['read'],maxOperationsPerCycle:10};

test('the registry is locked outside offline review',()=>{
  assert.throws(()=>openCapabilityRegistry('/tmp/x.sqlite',{mode:'locked',scope}),/CAPABILITY_LOCKED/);
  assert.throws(()=>openCapabilityRegistry('/tmp/x.sqlite',{mode:'offline-review',scope:null}),/INVALID_CAPABILITY_SCOPE/);
  assert.throws(()=>openCapabilityRegistry('relative.sqlite',{mode:'offline-review',scope}),/INVALID_CAPABILITY_CONFIG/);
});

test('a capability that is not in the fixed catalogue cannot be promoted',t=>{
  const r=registry(t);
  assert.throws(()=>r.propose({capability:'totally.new',level:'local-reviewed',payload,evidence}),/UNKNOWN_CAPABILITY/);
  assert.throws(()=>r.propose({capability:'perception.semantic',level:'unbounded',payload,evidence}),/INVALID_CAPABILITY_LEVEL/);
  assert.deepEqual(CAPABILITIES.slice(),['connect.remote','compute.remote','automation.scheduler','engineering.execute','perception.semantic','evolution.promote']);
  assert.deepEqual(LEVELS.slice(),['local-reviewed','remote-reviewed']);
});

test('a locked capability is locked until a promotion is activated',t=>{
  const r=registry(t);
  assert.equal(r.active('perception.semantic'),null);
  assert.equal(r.currentLevels()['perception.semantic'],'locked');
  const p=r.propose({capability:'perception.semantic',level:'local-reviewed',payload,evidence});
  assert.equal(p.gatePassed,true);
  // A candidate that is not activated changes nothing.
  assert.equal(r.active('perception.semantic'),null);
  assert.equal(r.currentLevels()['perception.semantic'],'locked');
});

test('a promotion needs the exact typed review',t=>{
  const r=registry(t);
  const p=r.propose({capability:'perception.semantic',level:'local-reviewed',payload,evidence});
  assert.throws(()=>r.activate({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE'}),/CAPABILITY_APPROVAL_REQUIRED/);
  assert.throws(()=>r.activate({id:p.id,reviewHash:'wrong',confirmation:'APPROVE wrong'}),/CAPABILITY_APPROVAL_REQUIRED/);
  assert.equal(r.active('perception.semantic'),null);
  const activated=r.activate({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
  assert.equal(activated.state,'active');
  assert.equal(r.currentLevels()['perception.semantic'],'local-reviewed');
  // The same candidate cannot be activated twice.
  assert.throws(()=>r.activate({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash}),/CAPABILITY_INACTIVE/);
});

test('a review whose own checks failed is refused by the system',t=>{
  const r=registry(t);
  const bad=r.propose({capability:'perception.semantic',level:'local-reviewed',payload,evidence:{...evidence,checks:[{id:'offline-rehearsal',passed:false}]}});
  assert.equal(bad.gatePassed,false);
  assert.equal(bad.gateReason,'REVIEW_CHECK_FAILED');
  // The system refuses the activation even with a correct review hash.
  assert.throws(()=>r.activate({id:bad.id,reviewHash:bad.reviewHash,confirmation:'APPROVE '+bad.reviewHash}),/CAPABILITY_GATE_REFUSED/);
  assert.equal(r.active('perception.semantic'),null);
});

test('a remote promotion needs an egress review and a bounded budget',t=>{
  const r=registry(t);
  const noReview=r.propose({capability:'connect.remote',level:'remote-reviewed',payload:{...payload,egressAllowed:true,egressReviewId:null,dailyBudgetMicroUsd:1000},evidence});
  assert.equal(noReview.gatePassed,false);
  assert.equal(noReview.gateReason,'EGRESS_REVIEW_MISSING');
  const noBudget=r.propose({capability:'connect.remote',level:'remote-reviewed',payload:{...payload,egressAllowed:true,dailyBudgetMicroUsd:0,egressReviewId:'egress-1'},evidence});
  assert.equal(noBudget.gatePassed,false);
  assert.equal(noBudget.gateReason,'REMOTE_BUDGET_MISSING');
});

test('a local promotion may not carry remote bounds',t=>{
  const r=registry(t);
  const p=r.propose({capability:'connect.remote',level:'local-reviewed',payload:{...payload,egressAllowed:true,egressReviewId:null,dailyBudgetMicroUsd:1000},evidence});
  assert.equal(p.gatePassed,false);
  assert.equal(p.gateReason,'REMOTE_BOUND_ON_LOCAL_PROMOTION');
  const withBudget=r.propose({capability:'connect.remote',level:'local-reviewed',payload:{...payload,egressAllowed:false,dailyBudgetMicroUsd:5},evidence});
  assert.equal(withBudget.gatePassed,false);
  assert.equal(withBudget.gateReason,'REMOTE_BOUND_ON_LOCAL_PROMOTION');
});

test('a remote promotion with a full review passes',t=>{
  const r=registry(t);
  const p=r.propose({capability:'connect.remote',level:'remote-reviewed',payload:{...payload,egressAllowed:true,dailyBudgetMicroUsd:1000,egressReviewId:'egress-1'},evidence});
  assert.equal(p.gatePassed,true);
  r.activate({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
  assert.equal(r.currentLevels()['connect.remote'],'remote-reviewed');
  assert.equal(r.active('connect.remote').payload.dailyBudgetMicroUsd,1000);
});

test('a new promotion supersedes the old one and keeps it',t=>{
  const r=registry(t);
  const first=r.propose({capability:'automation.scheduler',level:'local-reviewed',payload,evidence});
  r.activate({id:first.id,reviewHash:first.reviewHash,confirmation:'APPROVE '+first.reviewHash});
  const second=r.propose({capability:'automation.scheduler',level:'local-reviewed',payload:{...payload,maxOperationsPerCycle:25},evidence});
  r.activate({id:second.id,reviewHash:second.reviewHash,confirmation:'APPROVE '+second.reviewHash});
  assert.equal(r.active('automation.scheduler').version,second.version);
  const states=r.list().map(p=>p.state);
  assert.equal(states.filter(s=>s==='active').length,1);
  assert.equal(states.filter(s=>s==='superseded').length,1);
});

test('a capability can be demoted back to locked, and the demotion is reviewed',t=>{
  const r=registry(t);
  const p=r.propose({capability:'engineering.execute',level:'local-reviewed',payload,evidence});
  r.activate({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
  assert.throws(()=>r.demote({capability:'engineering.execute',reviewHash:p.reviewHash,confirmation:'DEMOTE wrong'}),/CAPABILITY_APPROVAL_REQUIRED/);
  const demoted=r.demote({capability:'engineering.execute',reviewHash:p.reviewHash,confirmation:'DEMOTE '+p.reviewHash});
  assert.equal(demoted.state,'locked');
  assert.equal(r.active('engineering.execute'),null);
  assert.equal(r.currentLevels()['engineering.execute'],'locked');
});

test('the catalogue only changes when the registry says so',t=>{
  const r=registry(t);
  const catalog=[{id:'perception.semantic',engine:'Perception',mode:'locked'},{id:'compute.mission',engine:'Execution',mode:'local-reviewed'}];
  assert.deepEqual(applyPromotions(catalog,r).map(c=>c.mode),['locked','local-reviewed']);
  const p=r.propose({capability:'perception.semantic',level:'local-reviewed',payload,evidence});
  r.activate({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
  const applied=applyPromotions(catalog,r);
  assert.equal(applied[0].mode,'local-reviewed');
  assert.equal(applied[0].promoted,true);
  assert.equal(applied[1].promoted,undefined);
});

test('the event chain verifies',t=>{
  const r=registry(t);
  const p=r.propose({capability:'evolution.promote',level:'local-reviewed',payload,evidence});
  r.activate({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
  const ok=r.verify();
  assert.equal(ok.valid,true);
  assert.ok(ok.entries>=2);
});

test('the CLI reads the registry and refuses an unknown command',t=>{
  const dir=fixture(t);
  const path=join(dir,'capability.sqlite');
  const r=openCapabilityRegistry(path,{mode:'offline-review',scope:{actor:'local-operator',tenant:'local'}});
  r.close();
  const run=args=>spawnSync(process.execPath,[cli,...args],{env:{...process.env,ETERNYX_CAPABILITY_REGISTRY_PATH:path},encoding:'utf8'});
  const levels=run(['levels']);
  assert.equal(levels.status,0);
  assert.equal(JSON.parse(levels.stdout)['perception.semantic'],'locked');
  const bad=run(['nonsense']);
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/INVALID_CAPABILITY_COMMAND/);
});
