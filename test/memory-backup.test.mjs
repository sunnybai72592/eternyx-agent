import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,createCipheriv} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openMemoryStore} from '../src/memory.mjs';
const scope={actor:'owner',tenant:'local'};
const note=body=>({kind:'note',title:'Recovery fixture',body});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-recovery-'));
 const stores=[];
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 const open=name=>{const s=openMemoryStore(join(dir,name));stores.push(s);return s;};
 return {open,dir,key:randomBytes(32)};
}
function forged(data,key){
 const schema='eternyx-memory-backup-v1',nonce=randomBytes(12);
 const cipher=createCipheriv('aes-256-gcm',key,nonce);
 cipher.setAAD(Buffer.from(JSON.stringify([schema,scope.tenant,scope.actor])));
 const ciphertext=Buffer.concat([cipher.update(JSON.stringify(data)),cipher.final()]);
 return {schema,nonce:nonce.toString('base64url'),tag:cipher.getAuthTag().toString('base64url'),ciphertext:ciphertext.toString('base64url')};
}
test('encrypted portable backup restores exact revisions, identity and timestamps across reopen',t=>{
 const {open,key}=fixture(t),source=open('source.sqlite'),m=source.scope(scope);
 let a=m.save(note('private fixture 🧪'));a=m.update(a.id,a.revision,note('changed private fixture 🧪'));
 m.save(note('second fixture'));
 const expected=m.export(),packet=m.exportEncrypted(key);
 assert.notEqual(m.exportEncrypted(key).nonce,packet.nonce);
 assert.equal(JSON.stringify(packet).includes('private fixture'),false);
 source.close();
 const dest=open('destination.sqlite');assert.deepEqual(dest.scope(scope).restoreEncrypted(packet,key),{restored:2});dest.close();
 const reopened=open('destination.sqlite');assert.deepEqual(reopened.scope(scope).export(),expected);
 assert.deepEqual(reopened.scope(scope).get(a.id),a);
});
test('wrong key, wrong actor, wrong tenant, modified ciphertext or tag fail closed',t=>{
 const {open,key}=fixture(t),m=open('source.sqlite').scope(scope);m.save(note('secret'));
 const packet=m.exportEncrypted(key),dest=open('target.sqlite');
 const changed=field=>{const b=Buffer.from(packet[field],'base64url');b[0]^=1;return {...packet,[field]:b.toString('base64url')};};
 for(const p of [changed('ciphertext'),changed('tag'),changed('nonce')])assert.throws(()=>dest.scope(scope).restoreEncrypted(p,key),/MEMORY_BACKUP_AUTH_FAILED/);
 assert.throws(()=>dest.scope(scope).restoreEncrypted(packet,randomBytes(32)),/MEMORY_BACKUP_AUTH_FAILED/);
 for(const other of [{...scope,actor:'other'},{...scope,tenant:'other'}]){
  assert.throws(()=>dest.scope(other).restoreEncrypted(packet,key),/MEMORY_BACKUP_AUTH_FAILED/);
  assert.deepEqual(dest.scope(other).list(),[]);
 }
 assert.deepEqual(dest.scope(scope).list(),[]);
});
test('restoration never replaces existing scope or unrelated data',t=>{
 const {open,key}=fixture(t),m=open('source.sqlite').scope(scope);m.save(note('original'));
 const packet=m.exportEncrypted(key),target=open('target.sqlite'),d=target.scope(scope);
 const keep=d.save(note('keep'));const other=target.scope({...scope,actor:'other'});const unrelated=other.save(note('unrelated'));
 assert.throws(()=>d.restoreEncrypted(packet,key),/MEMORY_RESTORE_SCOPE_NOT_EMPTY/);
 assert.deepEqual(d.list(),[keep]);assert.deepEqual(other.list(),[unrelated]);
 d.clear();assert.equal(d.restoreEncrypted(packet,key).restored,1);assert.deepEqual(other.list(),[unrelated]);
 assert.throws(()=>d.restoreEncrypted(packet,key),/MEMORY_RESTORE_SCOPE_NOT_EMPTY/);
});
test('late ID collision rolls back all preceding inserts',t=>{
 const {open,key,dir}=fixture(t),m=open('source.sqlite').scope(scope);m.save(note('a'));m.save(note('b'));
 const rows=m.export().records,packet=m.exportEncrypted(key),target=open('target.sqlite');
 const other=target.scope({...scope,actor:'other'});const x=other.save(note('keep'));
 const raw=new DatabaseSync(join(dir,'target.sqlite'));try{raw.prepare('UPDATE memory SET id=? WHERE id=?').run(rows[1].id,x.id);}finally{raw.close();}
 assert.throws(()=>target.scope(scope).restoreEncrypted(packet,key),/MEMORY_RESTORE_ID_CONFLICT/);
 assert.deepEqual(target.scope(scope).list(),[]);assert.equal(other.list()[0].body,'keep');
});
test('authenticated malformed payloads, invalid keys and noncanonical envelopes denied',t=>{
 const {open,key}=fixture(t),m=open('source.sqlite').scope(scope),r=m.save(note('one')),p=m.exportEncrypted(key),d=open('target.sqlite').scope(scope);
 for(const data of [{version:2,records:[r]},{version:1,records:[r,r]},{version:1,records:[{...r,revision:0}]},{version:1,records:[{...r,updatedAt:-1}]},{version:1,records:[{...r,kind:'policy'}]},{version:1,records:Array(129).fill(r)}]){
  assert.throws(()=>d.restoreEncrypted(forged(data,key),key),/INVALID_MEMORY/);
 }
 for(const packet of [{...p,extra:true},{...p,nonce:p.nonce+'='},{...p,ciphertext:'a'.repeat(6*1024*1024)}])assert.throws(()=>d.restoreEncrypted(packet,key),/INVALID_MEMORY_BACKUP/);
 assert.throws(()=>m.exportEncrypted(Buffer.alloc(31)),/INVALID_BACKUP_KEY/);assert.throws(()=>d.restoreEncrypted(p,'secret'),/INVALID_BACKUP_KEY/);
 assert.deepEqual(d.list(),[]);
});
test('global record quota rejects restore atomically',t=>{
 const {open,key}=fixture(t),source=open('source.sqlite').scope(scope);source.save(note('restore'));
 const target=open('target.sqlite');
 for(let i=0;i<4;i++){const s=target.scope({...scope,actor:'a'+i});for(let n=0;n<128;n++)s.save(note('fixture '+n));}
 assert.throws(()=>target.scope(scope).restoreEncrypted(source.exportEncrypted(key),key),/MEMORY_CAPACITY/);
 assert.deepEqual(target.scope(scope).list(),[]);
});
test('maximum scoped backup with escaped characters round trips within limits',t=>{
 const {open,key}=fixture(t),source=open('source.sqlite').scope(scope);
 for(let i=0;i<128;i++)source.save(note('x'+'\u0001'.repeat(4095)));
 const target=open('target.sqlite').scope(scope);assert.equal(target.restoreEncrypted(source.exportEncrypted(key),key).restored,128);
 assert.deepEqual(target.export(),source.export());
});
