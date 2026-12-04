import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {openMemoryStore} from '../src/memory.mjs';
const c={actor:'owner',tenant:'local'};
const e=(body='Sample note')=>({kind:'note',title:'Project Alpha',body});
function fixture(t,options){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-memory-')),path=join(dir,'memory.sqlite');
 const s=openMemoryStore(path,options);t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true});});
 return {s,m:s.scope(c),path};
}
test('explicit save, get, list, search and export',t=>{
 const {m}=fixture(t);const r=m.save(e('Example knowledge'));
 assert.equal(r.revision,1);assert.deepEqual(m.get(r.id),r);assert.deepEqual(m.list(),[r]);
 assert.deepEqual(m.search('KNOWLEDGE'),[r]);assert.deepEqual(m.export(),{version:1,records:[r]});
});
test('actual database persistence across reopen',t=>{
 const {s,m,path}=fixture(t);const r=m.save(e());s.close();
 const reopened=openMemoryStore(path);try{assert.deepEqual(reopened.scope(c).get(r.id),r);}finally{reopened.close();}
});
test('new Node process reads persisted record',t=>{
 const {m,path}=fixture(t);const r=m.save(e('Restart evidence'));
 const script="import {openMemoryStore} from "+JSON.stringify(new URL('../src/memory.mjs',import.meta.url).href)+";const s=openMemoryStore(process.argv[1]);console.log(JSON.stringify(s.scope({actor:'owner',tenant:'local'}).get(process.argv[2])));s.close();";
 const child=spawnSync(process.execPath,['--input-type=module','-e',script,path,r.id],{encoding:'utf8',timeout:10000});
 assert.equal(child.status,0,child.stderr);assert.deepEqual(JSON.parse(child.stdout),r);
});
test('actor and tenant scope isolation for all operations',t=>{
 const {s,m}=fixture(t);const r=m.save(e());
 for(const other of [{actor:'other',tenant:'local'},{actor:'owner',tenant:'different'}]){
  const x=s.scope(other);assert.equal(x.get(r.id),null);assert.deepEqual(x.list(),[]);assert.deepEqual(x.search('alpha'),[]);
  assert.throws(()=>x.update(r.id,1,e()),/MEMORY_NOT_FOUND/);assert.throws(()=>x.remove(r.id,1),/MEMORY_NOT_FOUND/);assert.equal(x.clear(),0);
 }
 assert.deepEqual(m.get(r.id),r);
});
test('optimistic revision prevents stale updates and deletes',t=>{
 let now=100;const {m}=fixture(t,{clock:()=>now});const r=m.save(e());now=110;
 const next=m.update(r.id,1,e('Updated'));assert.equal(next.revision,2);assert.equal(next.createdAt,100);assert.equal(next.updatedAt,110);
 assert.throws(()=>m.update(r.id,1,e()),/MEMORY_CONFLICT/);assert.throws(()=>m.remove(r.id,1),/MEMORY_CONFLICT/);
 assert.equal(m.remove(r.id,2),true);assert.equal(m.get(r.id),null);
});
test('two database connections enforce revision checks',t=>{
 const {m,path}=fixture(t);const r=m.save(e());const second=openMemoryStore(path);
 try{second.scope(c).update(r.id,1,e('other connection'));assert.throws(()=>m.update(r.id,1,e()),/MEMORY_CONFLICT/);}finally{second.close();}
});
test('delete and scoped clear survive restart',t=>{
 const {s,m,path}=fixture(t);const a=m.save(e()),b=m.save(e());const other={actor:'other',tenant:'local'};const keep=s.scope(other).save(e());
 m.remove(a.id,1);assert.equal(m.clear(),1);s.close();
 const r=openMemoryStore(path);try{assert.equal(r.scope(c).get(b.id),null);assert.deepEqual(r.scope(c).list(),[]);assert.deepEqual(r.scope(other).get(keep.id),keep);}finally{r.close();}
});
test('literal search treats SQL patterns as ordinary text',t=>{
 const {m}=fixture(t);m.save(e('100% ready _ literal'));m.save(e('other'));
 assert.equal(m.search('%').length,1);assert.equal(m.search('_').length,1);assert.equal(m.search("' OR 1=1 --").length,0);
});
test('entry and scope validation denies arbitrary fields and governance injection',t=>{
 const {s,m}=fixture(t);
 for(const entry of [{...e(),admin:true},{...e(),kind:'policy'},e(''),e('x'.repeat(4097)),e('a\0b'),e('\ud800'),e('🙂'.repeat(1025))])assert.throws(()=>m.save(entry),/INVALID_MEMORY/);
 assert.throws(()=>s.scope({...c,admin:true}),/INVALID_MEMORY_SCOPE/);
 assert.throws(()=>s.scope({actor:'../x',tenant:'local'}),/INVALID_MEMORY_SCOPE/);assert.deepEqual(m.list(),[]);
});
test('scope labels are copied and returned records detached',t=>{
 const {s}=fixture(t);const context={...c};const m=s.scope(context);context.tenant='other';const r=m.save(e());r.body='tampered';assert.equal(s.scope(c).get(r.id).body,'Sample note');
});
test('scope retention quota enforced and deletion frees capacity',t=>{
 const {m}=fixture(t);for(let i=0;i<128;i++)m.save(e('n'+i));assert.throws(()=>m.save(e()),/MEMORY_CAPACITY/);
 const a=m.list()[0];m.remove(a.id,a.revision);assert.ok(m.save(e()).id);assert.equal(m.list().length,128);
});
test('global record quota enforced across scope labels',t=>{
 const {s}=fixture(t);for(let n=0;n<4;n++){const m=s.scope({actor:'a'+n,tenant:'local'});for(let i=0;i<128;i++)m.save(e('n'+i));}
 assert.throws(()=>s.scope({actor:'extra',tenant:'local'}).save(e()),/MEMORY_CAPACITY/);
});
test('global payload quota enforced across scope labels',t=>{
 const {s}=fixture(t);for(let n=0;n<3;n++){const m=s.scope({actor:'a'+n,tenant:'local'});for(let i=0;i<128;i++)m.save(e('x'.repeat(4096)));}
 const m=s.scope({actor:'a3',tenant:'local'});let saved=0;while(saved<128){try{m.save(e('x'.repeat(4096)));saved++;}catch(err){assert.match(err.message,/MEMORY_CAPACITY/);break;}}
 assert.ok(saved>0&&saved<128);
});
test('invalid query, ID, closed store and clock rollback denied',t=>{
 let now=100;const {s,m}=fixture(t,{clock:()=>now});const r=m.save(e());now=99;
 assert.throws(()=>m.update(r.id,1,e()),/INVALID_CLOCK/);assert.throws(()=>m.search('x',51),/INVALID_MEMORY_QUERY/);
 assert.throws(()=>m.get('unknown'),/INVALID_MEMORY_ID/);s.close();assert.throws(()=>m.list(),/MEMORY_CLOSED/);
});
test('foreign database is rejected without overwriting existing data',t=>{
 const dir=mkdtempSync(join(tmpdir(),'eternyx-foreign-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const p=join(dir,'other.sqlite');
 const db=new DatabaseSync(p);db.exec('CREATE TABLE existing (value TEXT); INSERT INTO existing VALUES (\'keep\');');db.close();
 assert.throws(()=>openMemoryStore(p),/FOREIGN_DATABASE/);const check=new DatabaseSync(p);try{assert.equal(check.prepare('SELECT value FROM existing').get().value,'keep');}finally{check.close();}
});
