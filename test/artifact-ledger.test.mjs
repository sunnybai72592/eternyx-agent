import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,existsSync,renameSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {openArtifactLedger} from '../src/artifact-ledger.mjs';
const scope={actor:'owner',tenant:'local'};
const request=(eventId='event',file='report.md',content='# Example π')=>({eventId,file,content});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-ledger-')),root=join(dir,'out'),path=join(dir,'ledger.sqlite');
 mkdirSync(root,{mode:0o700});const config={mode:'local-rehearsal',root,scope,allowedFiles:['report.md','data.json']};
 const stores=[];const open=(opts={})=>{const s=openArtifactLedger(path,{...config,...opts});stores.push(s);return s;};
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 return {open,dir,root,path,config};
}
test('review survives restart; approved publication and receipt survive another reopen',t=>{
 const f=fixture(t),a=f.open(),review=a.prepare(request());a.close();assert.equal(existsSync(join(f.root,'report.md')),false);
 const b=f.open();assert.deepEqual(b.inspect(review.id),review);assert.throws(()=>b.execute({...approval(review),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=b.execute(approval(review));assert.equal(done.state,'completed');b.close();
 const c=f.open();assert.deepEqual(c.prepare(request()),done);assert.equal(c.verifyReceipt(done.id,done.result),true);assert.throws(()=>c.execute(approval(review)),/RUN_INACTIVE/);
 assert.equal(readFileSync(join(f.root,'report.md'),'utf8'),request().content);
 assert.throws(()=>c.prepare(request('event','report.md','other')),/EVENT_CONFLICT/);
});
test('two open ledgers never dispatch the same grant twice or overwrite a different approved destination',t=>{
 const f=fixture(t),a=f.open(),b=f.open(),x=a.prepare(request()),y=b.prepare(request('two','report.md','second'));
 assert.equal(a.execute(approval(x)).state,'completed');assert.throws(()=>b.execute(approval(x)),/RUN_INACTIVE/);
 assert.equal(b.execute(approval(y)).state,'uncertain');assert.equal(readFileSync(join(f.root,'report.md'),'utf8'),request().content);
 assert.equal(b.observe(y.id,'OBSERVE_WITHOUT_RETRY').observation,'different-bytes');
});
test('actual process death after durable claim and before publication does not reopen authority',t=>{
 const f=fixture(t),a=f.open({clock:()=>1000}),r=a.prepare(request());a.close();
 const module=new URL('../src/artifact-ledger.mjs',import.meta.url).href;
 const script="import {openArtifactLedger} from "+JSON.stringify(module)+";let n=0;const cfg="+JSON.stringify(f.config)+";const s=openArtifactLedger("+JSON.stringify(f.path)+",{...cfg,clock:()=>{if(++n===2)process.exit(73);return 1001;}});s.execute("+JSON.stringify(approval(r))+");";
 const child=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:10000});
 assert.equal(child.status,73,child.stderr);
 const b=f.open({clock:()=>1002});assert.equal(b.inspect(r.id).state,'claimed');assert.throws(()=>b.execute(approval(r)),/RUN_INACTIVE/);
 assert.deepEqual(b.observe(r.id,'OBSERVE_WITHOUT_RETRY'),{id:r.id,ledgerState:'claimed',observation:'absent',provesPublication:false,retried:false});
 writeFileSync(join(f.root,'report.md'),request().content);
 assert.equal(b.observe(r.id,'OBSERVE_WITHOUT_RETRY').observation,'matching-bytes');assert.equal(b.inspect(r.id).state,'claimed');assert.equal(b.verifyReceipt(r.id,{}),false);
});
test('revocation, cancellation and expiry persist across reopen',t=>{
 let now=100;const f=fixture(t),a=f.open({clock:()=>now}),x=a.prepare(request()),y=a.prepare(request('two','data.json','{}')),z=a.prepare(request('three'));
 a.cancel(x.id);a.revoke('data.json');a.close();now+=300000;
 const b=f.open({clock:()=>now});assert.equal(b.inspect(x.id).state,'cancelled');assert.equal(b.inspect(y.id).state,'revoked');assert.equal(b.inspect(z.id).state,'expired');
 assert.throws(()=>b.prepare(request('four','data.json','{}')),/RESOURCE_REVOKED/);assert.throws(()=>b.execute(approval(z)),/RUN_INACTIVE/);assert.throws(()=>b.observe(z.id,'OBSERVE_WITHOUT_RETRY'),/OBSERVATION_INACTIVE/);
});
test('scope, allowlist, root replacement and database placement fail closed',t=>{
 const f=fixture(t),a=f.open();a.close();
 assert.throws(()=>f.open({scope:{actor:'other',tenant:'local'}}),/SCOPE_OR_ROOT_DENIED/);
 assert.throws(()=>f.open({allowedFiles:['data.json']}),/SCOPE_OR_ROOT_DENIED/);
 assert.throws(()=>openArtifactLedger(join(f.root,'ledger.sqlite'),f.config),/DATABASE_IN_OUTPUT/);
 renameSync(f.root,join(f.dir,'old'));mkdirSync(f.root,{mode:0o700});assert.throws(()=>f.open(),/SCOPE_OR_ROOT_DENIED/);
});
test('stored success without correct evidence is denied on reopen; changed files do not rewrite historical receipts',t=>{
 const f=fixture(t),a=f.open(),r=a.prepare(request()),done=a.execute(approval(r));
 writeFileSync(join(f.root,'report.md'),'changed');assert.equal(a.observe(r.id,'OBSERVE_WITHOUT_RETRY').observation,'different-bytes');assert.equal(a.verifyReceipt(r.id,done.result),true);a.close();
 const db=new DatabaseSync(f.path);db.prepare('UPDATE artifact_runs SET result=NULL WHERE id=?').run(r.id);db.close();
 const b=f.open();assert.throws(()=>b.inspect(r.id),/LEDGER_INTEGRITY/);
});
test('default lock, invalid content and foreign database reject without changing foreign records',t=>{
 const f=fixture(t);assert.throws(()=>openArtifactLedger(f.path),/LOCKED/);
 const a=f.open();for(const q of [request('bad','../x.md'),request('bad','report.md','a\0b'),request('bad','report.md','x'.repeat(65537))])assert.throws(()=>a.prepare(q),/INVALID_REQUEST/);
 const p=join(f.dir,'foreign.sqlite'),db=new DatabaseSync(p);db.exec("CREATE TABLE keep(v TEXT); INSERT INTO keep VALUES('preserve')");db.close();
 // The foreign file is private so that rejection exercises schema ownership.
 chmodSync(p,0o600);assert.throws(()=>openArtifactLedger(p,f.config),/FOREIGN_DB/);const check=new DatabaseSync(p);try{assert.equal(check.prepare('SELECT v FROM keep').get().v,'preserve');}finally{check.close();}
});
