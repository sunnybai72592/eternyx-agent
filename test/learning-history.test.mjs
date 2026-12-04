import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openLearningHistory} from '../src/learning-history.mjs';
const seed={observations:Array.from({length:12},(_,i)=>i*3),validationStart:8},scope={actor:'owner',tenant:'local'};
const opts={mode:'offline-review',scope,seed};
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const actual=(r,v)=>({id:r.id,commitmentHash:r.commitment.commitmentHash,actual:v});
function fixture(t,extra={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-learning-')),path=join(dir,'history.sqlite'),stores=[];
 const reopen=()=>{const s=openLearningHistory(path,{...opts,...extra});stores.push(s);return s;};
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 return {path,reopen,r:reopen()};
}
test('prediction is committed before observation and survives restart',t=>{
 const {r,reopen}=fixture(t);const p=r.prepare('first');
 assert.equal(p.manifest.forecast.candidate,36);assert.equal(p.outcome,null);
 assert.throws(()=>r.observe({id:p.id,commitmentHash:'wrong',actual:36}),/COMMITMENT_REQUIRED/);
 assert.throws(()=>r.commit({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const c=r.commit(approve(p));assert.equal(c.state,'committed');r.close();
 const s=reopen();assert.deepEqual(s.inspect(c.id),c);
 assert.throws(()=>s.prepare('next'),/ACTIVE_FORECAST/);assert.throws(()=>s.cancel(c.id),/INACTIVE/);
 const o=s.observe(actual(c,36));assert.equal(o.outcome.baselineError,3);assert.equal(o.outcome.candidateError,0);
 const q=s.prepare('next');assert.equal(q.manifest.observationIndex,13);assert.equal(q.manifest.forecast.candidate,39);assert.equal(q.manifest.previousOutcomeHash,o.outcome.outcomeHash);
});
test('two stores serialize exact one-use approval and immutable outcomes',t=>{
 const {r,reopen}=fixture(t),s=reopen(),p=r.prepare('one');
 assert.deepEqual(s.prepare('one'),p);const c=s.commit(approve(p));
 assert.throws(()=>r.commit(approve(p)),/INACTIVE/);
 const o=r.observe(actual(c,35));assert.deepEqual(s.observe(actual(c,35)),o);
 assert.throws(()=>s.observe(actual(c,36)),/OUTCOME_CONFLICT/);
 assert.deepEqual(s.prepare('one'),o);assert.equal(s.summary().paired,1);assert.equal(s.summary().candidateWins,1);
});
test('poor outcome remains recorded and subsequent abstention is not a candidate win',t=>{
 const {r}=fixture(t),c=r.commit(approve(r.prepare('one')));r.observe(actual(c,30));
 const s=r.summary();assert.equal(s.candidateLosses,1);assert.equal(s.baselineErrorPaired,3);assert.equal(s.candidateErrorPaired,6);
 const p=r.prepare('two');assert.equal(p.manifest.forecast.candidate,null);
 const next=r.commit(approve(p));r.observe(actual(next,33));
 const total=r.summary();assert.equal(total.observed,2);assert.equal(total.paired,1);assert.equal(total.abstentions,1);assert.equal(total.candidateLosses,1);
 assert.throws(()=>r.promote(),/PROMOTION_LOCKED/);
});
test('expiry and denied approval persist clock high-water across restart',t=>{
 let time=1000;const {r,reopen}=fixture(t,{clock:()=>time});const p=r.prepare('old');time+=300000;
 assert.throws(()=>r.commit(approve(p)),/INACTIVE/);time--;
 assert.throws(()=>reopen().list(),/INVALID_CLOCK/);time++;
 assert.equal(reopen().inspect(p.id).state,'expired');const q=r.prepare('next');r.cancel(q.id);
 assert.throws(()=>r.commit(approve(q)),/INACTIVE/);
});
test('scope, seed and foreign database protected',t=>{
 const {path}=fixture(t);assert.throws(()=>openLearningHistory(path,{scope,seed}),/LOCKED/);
 assert.throws(()=>openLearningHistory(path,{...opts,scope:{actor:'other',tenant:'local'}}),/SCOPE_DENIED/);
 assert.throws(()=>openLearningHistory(path,{...opts,seed:{...seed,observations:seed.observations.map(n=>n+1)}}),/SEED_CONFLICT/);
 const foreign=path+'.foreign',db=new DatabaseSync(foreign);db.exec("CREATE TABLE keep(v TEXT); INSERT INTO keep VALUES('safe');");db.close();
 assert.throws(()=>openLearningHistory(foreign,opts),/FOREIGN_DB/);
 const check=new DatabaseSync(foreign);try{assert.equal(check.prepare('SELECT v FROM keep').get().v,'safe');}finally{check.close();}
});
test('semantic outcome tamper with recomputed digest denies history and new forecasts',t=>{
 const {r,path}=fixture(t),c=r.commit(approve(r.prepare('one'))),o=r.observe(actual(c,36));
 const {outcomeHash,...body}=o.outcome;body.candidateError=500;
 const db=new DatabaseSync(path);try{db.prepare('UPDATE learning_runs SET outcome=? WHERE id=?').run(JSON.stringify({...body,outcomeHash:createHash('sha256').update(JSON.stringify(body)).digest('hex')}),o.id);}finally{db.close();}
 assert.throws(()=>r.summary(),/INTEGRITY/);assert.throws(()=>r.prepare('two'),/INTEGRITY/);
});
test('retention cap keeps replay tombstones without eviction',t=>{
 const {r}=fixture(t);for(let i=0;i<64;i++)r.cancel(r.prepare('e'+i).id);
 assert.throws(()=>r.prepare('overflow'),/CAPACITY/);assert.equal(r.prepare('e0').state,'cancelled');assert.equal(r.list().length,64);
});
