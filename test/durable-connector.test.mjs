import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {openDurableConnectorRegistry} from '../src/durable-connector.mjs';
const scope={actor:'owner',tenant:'tenant'};
const options={mode:'offline-rehearsal',scope};
const def=()=>({id:'inventory',revision:'v1',scope,fields:['stock','private'],operations:[{id:'read',fields:['stock'],resourceIds:['a']}],records:[{id:'a',values:{stock:7,private:'not returned'}},{id:'b',values:{stock:9,private:'not permitted'}}]});
const req=(eventId='event')=>({eventId,connectorId:'inventory',operationId:'read',resourceId:'a'});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t,opts={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-connector-')),path=join(dir,'connector.sqlite'),stores=[];
 const reopen=()=>{const r=openDurableConnectorRegistry(path,{...options,...opts});stores.push(r);return r;};
 t.after(()=>{for(const r of stores)r.close();rmSync(dir,{recursive:true,force:true});});
 return {path,reopen,r:reopen()};
}
test('lock, scope-bound database and foreign database preservation',t=>{
 const {r,path}=fixture(t);r.register(def());
 assert.throws(()=>openDurableConnectorRegistry(path,{scope}),/LOCKED/);
 assert.throws(()=>openDurableConnectorRegistry(path,{...options,scope:{actor:'other',tenant:'tenant'}}),/SCOPE_DENIED/);
 assert.throws(()=>openDurableConnectorRegistry(path,{...options,scope:{actor:'owner',tenant:'other'}}),/SCOPE_DENIED/);
 const foreign=path+'.foreign',db=new DatabaseSync(foreign);db.exec("CREATE TABLE keep(v TEXT); INSERT INTO keep VALUES('preserved');");db.close();
 assert.throws(()=>openDurableConnectorRegistry(foreign,options),/FOREIGN_DB/);
 const check=new DatabaseSync(foreign);try{assert.equal(check.prepare('SELECT v FROM keep').get().v,'preserved');}finally{check.close();}
});
test('pending review survives reopen and exact execution is one-use across stores',t=>{
 const {r,reopen}=fixture(t);r.register(def());const a=r.prepare(req());r.close();
 const s=reopen();assert.deepEqual(s.inspect(a.id),a);assert.equal(a.result,null);
 assert.throws(()=>s.execute({...approval(a),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=s.execute(approval(a));assert.equal(done.state,'completed');assert.deepEqual(done.result.output,{resourceId:'a',values:{stock:7}});
 const next=reopen();assert.deepEqual(next.prepare(req()),done);assert.equal(next.verifyReceipt(a.id,done.result),true);
 assert.throws(()=>next.execute(approval(a)),/INACTIVE/);
});
test('revocation is durable across connections and historical receipt remains valid',t=>{
 const {r,reopen}=fixture(t);r.register(def());const a=r.prepare(req()),done=r.execute(approval(a)),b=r.prepare(req('second'));
 const other=reopen();other.revoke('inventory');
 assert.equal(r.inspect(b.id).state,'revoked');assert.throws(()=>r.execute(approval(b)),/INACTIVE/);
 assert.throws(()=>reopen().prepare(req('third')),/UNAVAILABLE/);
 assert.equal(other.verifyReceipt(a.id,done.result),true);assert.throws(()=>other.register(def()),/ALREADY_REGISTERED/);
});
test('scope and resource denial, canonical request replay and conflicting event',t=>{
 const {r}=fixture(t);assert.throws(()=>r.register({...def(),scope:{actor:'other',tenant:'tenant'}}),/SCOPE_DENIED/);
 r.register(def());assert.throws(()=>r.prepare({...req(),resourceId:'b'}),/RESOURCE_DENIED/);
 const a=r.prepare(req());assert.deepEqual(r.prepare({resourceId:'a',operationId:'read',connectorId:'inventory',eventId:'event'}),a);
 const other=def();other.id='other';r.register(other);assert.throws(()=>r.prepare({...req(),connectorId:'other'}),/EVENT_CONFLICT/);
});
test('expiry, cancellation and clock high-water survive restart',t=>{
 let time=1000;const {r,reopen}=fixture(t,{clock:()=>time});r.register(def());const a=r.prepare(req()),b=r.prepare(req('second'));r.cancel(a.id);
 time+=300000;const s=reopen();assert.throws(()=>s.execute(approval(b)),/INACTIVE/);assert.equal(s.inspect(b.id).state,'expired');assert.equal(s.inspect(a.id).state,'cancelled');
 time--;assert.throws(()=>reopen().catalog(),/INVALID_CLOCK/);
});
test('completed result tampering with recomputed hash and missing result fail closed',t=>{
 const {r,path,reopen}=fixture(t);r.register(def());const a=r.prepare(req()),done=r.execute(approval(a));
 const db=new DatabaseSync(path);try{
  const {resultHash,...body}=structuredClone(done.result);body.output.values.stock=900;
  db.prepare('UPDATE connector_runs SET result=? WHERE id=?').run(JSON.stringify({...body,resultHash:createHash('sha256').update(JSON.stringify(body)).digest('hex')}),a.id);
  assert.throws(()=>reopen().inspect(a.id),/INTEGRITY/);
  db.prepare('UPDATE connector_runs SET result=NULL WHERE id=?').run(a.id);assert.throws(()=>r.inspect(a.id),/INTEGRITY/);
 }finally{db.close();}
});
test('actual separate process commits receipt; parent cannot execute same approval again',t=>{
 const {r,path}=fixture(t);r.register(def());const a=r.prepare(req());
 const url=new URL('../src/durable-connector.mjs',import.meta.url).href;
 const script='import {openDurableConnectorRegistry} from '+JSON.stringify(url)+'; const r=openDurableConnectorRegistry(process.argv[1],'+JSON.stringify(options)+'); r.execute(JSON.parse(process.argv[2])); process.exit(0);';
 const p=spawnSync(process.execPath,['--input-type=module','-e',script,path,JSON.stringify(approval(a))],{encoding:'utf8',timeout:10000});
 assert.equal(p.status,0,p.stderr);assert.equal(r.inspect(a.id).state,'completed');assert.throws(()=>r.execute(approval(a)),/INACTIVE/);
});
test('bounded terminal event retention prevents eviction and replay',t=>{
 const {r}=fixture(t);r.register(def());for(let i=0;i<64;i++)r.cancel(r.prepare(req('e'+i)).id);
 assert.throws(()=>r.prepare(req('overflow')),/RUN_CAPACITY/);assert.equal(r.prepare(req('e0')).state,'cancelled');
});
