import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {openMemoryStore,MEMORY_RESTORE_CONSENT as consent} from '../src/memory.mjs';
const ctx={actor:'owner',tenant:'local'},other={actor:'other',tenant:'local'};
const note=body=>({kind:'note',title:'Recovery',body});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-recovery-'));
 const stores=[];
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 return name=>{const s=openMemoryStore(join(dir,name+'.sqlite'));stores.push(s);return s;};
}
function resign(b){const {sha256,...payload}=b;return {...payload,sha256:createHash('sha256').update(JSON.stringify(payload)).digest('hex')};}
test('scope backup restores identity, revisions and timestamps to a fresh database and survives reopen',t=>{
 const open=fixture(t),source=open('source'),m=source.scope(ctx);
 const a=m.save(note('before'));m.update(a.id,1,note('after'));m.save(note('second'));
 source.scope(other).save(note('private other'));
 const backup=m.backup(),target=open('target');
 assert.equal(backup.records.length,2);assert.deepEqual(target.scope(ctx).restore(JSON.parse(JSON.stringify(backup)),consent),{restored:2});
 assert.deepEqual(target.scope(ctx).list(),m.list());assert.deepEqual(target.scope(other).list(),[]);
 target.close();assert.deepEqual(open('target').scope(ctx).list(),m.list());
});
test('explicit consent, wrong tenant and wrong actor denied without mutation',t=>{
 const open=fixture(t),source=open('source').scope(ctx),target=open('target');source.save(note('one'));const b=source.backup();
 assert.throws(()=>target.scope(ctx).restore(b),/MEMORY_RESTORE_CONSENT_REQUIRED/);
 for(const c of [other,{actor:'owner',tenant:'different'}])assert.throws(()=>target.scope(c).restore(b,consent),/INVALID_MEMORY_BACKUP/);
 assert.deepEqual(target.scope(ctx).list(),[]);
});
test('corruption, duplicate IDs, malformed revisions and extra fields denied atomically',t=>{
 const open=fixture(t),source=open('source').scope(ctx),target=open('target').scope(ctx);source.save(note('one'));source.save(note('two'));
 const b=source.backup(),changed=structuredClone(b);changed.records[1].body='changed';
 assert.throws(()=>target.restore(changed,consent),/MEMORY_BACKUP_DIGEST_MISMATCH/);
 const dup=structuredClone(b);dup.records[1].id=dup.records[0].id;
 const bad=structuredClone(b);bad.records[1].revision=0;
 for(const x of [resign(dup),resign(bad),{...b,extra:true}])assert.throws(()=>target.restore(x,consent),/INVALID_MEMORY_BACKUP/);
 assert.deepEqual(target.list(),[]);
});
test('never replaces an existing scope and repeated restore is denied',t=>{
 const open=fixture(t),source=open('source').scope(ctx),target=open('target').scope(ctx);source.save(note('one'));const b=source.backup();const existing=target.save(note('keep'));
 assert.throws(()=>target.restore(b,consent),/MEMORY_RESTORE_SCOPE_NOT_EMPTY/);assert.deepEqual(target.list(),[existing]);
 target.remove(existing.id,existing.revision);target.restore(b,consent);
 assert.throws(()=>target.restore(b,consent),/MEMORY_RESTORE_SCOPE_NOT_EMPTY/);
});
test('late global ID collision rolls back prior inserts and preserves other scope',t=>{
 const open=fixture(t),s=open('source').scope(ctx),target=open('target'),m=target.scope(ctx),keep=target.scope(other).save(note('keep'));
 s.save(note('one'));s.save(note('two'));const b=s.backup();b.records[1].id=keep.id;
 assert.throws(()=>m.restore(resign(b),consent),/MEMORY_RESTORE_ID_CONFLICT/);
 assert.deepEqual(m.list(),[]);assert.deepEqual(target.scope(other).list(),[keep]);
});
test('global record quota denies whole restore rather than partially inserting',t=>{
 const open=fixture(t),s=open('source').scope(ctx),target=open('target');s.save(note('one'));s.save(note('two'));
 for(let n=0;n<4;n++){const m=target.scope({actor:'actor'+n,tenant:'local'});for(let i=0;i<(n===3?127:128);i++)m.save(note('fixture'));}
 assert.throws(()=>target.scope(ctx).restore(s.backup(),consent),/MEMORY_CAPACITY/);
 assert.deepEqual(target.scope(ctx).list(),[]);assert.equal(target.scope({actor:'actor3',tenant:'local'}).list().length,127);
});
