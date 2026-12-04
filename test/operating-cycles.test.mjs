import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';import {createHash} from 'node:crypto';
import {openOperatingCycles} from '../src/operating-cycles.mjs';
import enterprise from '../examples/enterprise-snapshot.json' with {type:'json'};
import commerce from '../examples/commerce-snapshot.json' with {type:'json'};
import security from '../examples/security-snapshot.json' with {type:'json'};
const scope={actor:'operator',tenant:'local',businessId:enterprise.businessId,sellerId:commerce.sellerId,assetId:security.assetId};
const input={snapshots:{enterprise,commerce,security},allocation:{budget:7,highCost:2,normalCost:1,highValue:10,normalValue:1,requireHigh:true}};
const approval=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'operating-cycles-')),path=join(dir,'cycles.sqlite'),stores=[];let time=1000;
 const reopen=(s=scope)=>{const q=openOperatingCycles(path,{mode:'offline-review',scope:s,clock:()=>time});stores.push(q);return q;};
 t.after(()=>{for(const q of stores)q.close();rmSync(dir,{recursive:true,force:true});});return {path,reopen,advance:n=>time+=n,q:reopen()};}
test('durable reviewed cycle, restart, new snapshot comparison and no automatic action',t=>{
 const {q,reopen,advance}=fixture(t);const p=q.submit({eventId:'first',input});assert.equal(p.result,null);q.close();
 const a=reopen();assert.deepEqual(a.list()[0],p);const first=a.analyze(approval(p));assert.equal(first.result.workflow.selectedCount,4);assert.ok(first.result.changes.every(c=>c.state==='initial_finding'));a.close();
 const b=reopen();advance(1);const next=structuredClone(input);next.snapshots.security.controls.adminMfa=true;next.snapshots.enterprise.inventory[1].availableUnits=4;
 const p2=b.submit({eventId:'second',input:next});assert.equal(p2.manifest.previousResultHash,first.result.resultHash);const second=b.analyze(approval(p2));
 assert.equal(second.result.changes.find(c=>c.id==='Cyber-review_high_security_gaps').state,'not_reported_in_current_snapshot');
 assert.equal(second.result.changes.find(c=>c.id==='Enterprise-review_unallocated_orders').state,'changed');
 assert.equal(second.result.changes.find(c=>c.id==='Finance-review_payout_difference').state,'unchanged');
 assert.equal(second.result.remediationVerified,false);assert.equal(second.result.externalActions,false);assert.equal(second.result.scheduled,false);assert.deepEqual(reopen().list(),[first,second]);
});
test('same event is idempotent, conflicting event and overlapping review denied across connections',t=>{
 const {q,reopen}=fixture(t);const p=q.submit({eventId:'first',input}),b=reopen();assert.deepEqual(b.submit({eventId:'first',input}),p);
 assert.throws(()=>b.submit({eventId:'first',input:{...input,allocation:{...input.allocation,budget:1}}}),/EVENT_CONFLICT/);
 assert.throws(()=>b.submit({eventId:'next',input}),/REVIEW_PENDING/);assert.throws(()=>b.analyze({...approval(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=b.analyze(approval(p));assert.deepEqual(q.submit({eventId:'first',input}),done);assert.throws(()=>q.analyze(approval(p)),/INACTIVE/);
});
test('scope bound across reopen and input rejects cross-scope evidence',t=>{
 const {q,reopen}=fixture(t);for(const key of Object.keys(scope))assert.throws(()=>reopen({...scope,[key]:'other'}),/CYCLE_SCOPE_DENIED/);
 const wrong=structuredClone(input);wrong.snapshots.commerce.sellerId='other';assert.throws(()=>q.submit({eventId:'wrong',input:wrong}),/COLLECTIVE_SCOPE_DENIED/);
 assert.deepEqual(q.list(),[]);
});
test('expiry, cancelled cycle, persisted clock high-water and terminal replay',t=>{
 const {q,reopen,advance}=fixture(t);const a=q.submit({eventId:'a',input});advance(300000);
 assert.equal(q.list()[0].state,'expired');assert.throws(()=>q.analyze(approval(a)),/INACTIVE/);
 const b=q.submit({eventId:'b',input});q.cancel(b.eventId);assert.equal(reopen().submit({eventId:'b',input}).state,'cancelled');q.close();advance(-1);assert.throws(()=>reopen().list(),/INVALID_CLOCK/);
});
test('tampered result cannot pass semantic verification by recomputing digest',t=>{
 const {q,path}=fixture(t),p=q.submit({eventId:'a',input}),done=q.analyze(approval(p));
 const r=structuredClone(done.result);r.changes[0].state='remediated';delete r.resultHash;r.resultHash=createHash('sha256').update(JSON.stringify(r)).digest('hex');
 const db=new DatabaseSync(path);try{db.prepare('UPDATE cycles SET result=? WHERE event_id=?').run(JSON.stringify(r),'a');}finally{db.close();}
 assert.throws(()=>q.list(),/CYCLE_RESULT_INTEGRITY/);
});
test('failed completion transaction leaves pending review, explicit retry only',t=>{
 const {q,path,reopen}=fixture(t),p=q.submit({eventId:'a',input});
 const db=new DatabaseSync(path);db.exec("CREATE TRIGGER test_fail BEFORE UPDATE OF result ON cycles BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");
 try{assert.throws(()=>q.analyze(approval(p)),/synthetic failure/);assert.equal(q.list()[0].state,'awaiting_review');db.exec('DROP TRIGGER test_fail');}finally{db.close();}
 q.close();const b=reopen();assert.equal(b.list()[0].result,null);assert.equal(b.analyze(approval(p)).state,'completed');
});
test('retention bounds retain event tombstones; foreign database is not overwritten',t=>{
 const {q}=fixture(t);for(let i=0;i<16;i++)q.cancel(q.submit({eventId:'e'+i,input}).eventId);
 assert.throws(()=>q.submit({eventId:'extra',input}),/CYCLE_CAPACITY/);assert.equal(q.submit({eventId:'e0',input}).state,'cancelled');
 const dir=mkdtempSync(join(tmpdir(),'foreign-cycle-')),path=join(dir,'foreign.sqlite');t.after(()=>rmSync(dir,{recursive:true,force:true}));const db=new DatabaseSync(path);db.exec('CREATE TABLE preserve(x); INSERT INTO preserve VALUES(7)');db.close();
 assert.throws(()=>openOperatingCycles(path,{mode:'offline-review',scope}),/FOREIGN_CYCLE_DATABASE/);const check=new DatabaseSync(path);try{assert.equal(check.prepare('SELECT x FROM preserve').get().x,7);}finally{check.close();}
});

test('denied expired approval commits clock and expiry even without intervening history read',t=>{
 const {q,reopen,advance}=fixture(t),r=q.submit({eventId:'expired-directly',input});
 advance(300000);assert.throws(()=>q.analyze(approval(r)),/INACTIVE/);q.close();
 advance(-1);const b=reopen();assert.throws(()=>b.analyze(approval(r)),/INVALID_CLOCK/);
 advance(1);assert.equal(b.list()[0].state,'expired');assert.equal(b.list()[0].result,null);
});
test('wrong approval commits observed time and rejects later clock rollback',t=>{
 const {q,advance}=fixture(t),r=q.submit({eventId:'wrong-digest',input});
 advance(1000);assert.throws(()=>q.analyze({...approval(r),confirmation:'wrong'}),/APPROVAL_REQUIRED/);
 advance(-1);assert.throws(()=>q.analyze(approval(r)),/INVALID_CLOCK/);
 advance(1);assert.equal(q.analyze(approval(r)).state,'completed');
});
