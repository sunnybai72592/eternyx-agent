import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openAuditChain,AUDIT_GENESIS_HASH} from '../src/audit-chain.mjs';
const key=Buffer.from('a'.repeat(32));
const scope={actor:'alice',tenant:'acme'};
// An attacker with direct file access can drop the append-only guards, but
// the hash chain and the signatures still expose the edit.
function tamper(path,fn){
 const db=new DatabaseSync(path);
 db.exec('DROP TRIGGER IF EXISTS audit_no_update; DROP TRIGGER IF EXISTS audit_no_delete;');
 fn(db);
 db.close();
}
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-audit-')),path=join(dir,'audit.sqlite');
 const stores=[];const open=(o={})=>{const s=openAuditChain(path,{key,...o});stores.push(s);return s;};
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 return {open,dir,path};
}
test('appended entries form a valid chain',t=>{
 const f=fixture(t),a=f.open();
 a.append(scope,'mission.started',{mission:'m1'});
 a.append(scope,'mission.completed',{mission:'m1'});
 const v=a.verify();
 assert.equal(v.valid,true);
 assert.equal(v.entries,2);
 assert.equal(v.headHash!==AUDIT_GENESIS_HASH,true);
});
test('first entry commits to the genesis hash',t=>{
 const f=fixture(t),a=f.open();
 const e=a.append(scope,'mission.started',{mission:'m1'});
 assert.equal(e.prevHash,AUDIT_GENESIS_HASH);
 assert.equal(e.seq,1);
});
test('each entry commits to its predecessor',t=>{
 const f=fixture(t),a=f.open();
 const first=a.append(scope,'mission.started',{});
 const second=a.append(scope,'mission.completed',{});
 assert.equal(second.prevHash,first.entryHash);
});
test('chain survives reopen and stays appendable',t=>{
 const f=fixture(t);
 const a=f.open();a.append(scope,'mission.started',{});a.close();
 const b=f.open();
 assert.equal(b.verify().valid,true);
 b.append(scope,'mission.completed',{});
 assert.equal(b.verify().entries,2);
});
test('payload tampering is detected',t=>{
 const f=fixture(t),a=f.open();
 a.append(scope,'mission.started',{mission:'m1'});
 a.close();
 tamper(f.path,db=>db.prepare("UPDATE audit_entries SET payload='{\"mission\":\"m2\"}' WHERE seq=1").run());
 const b=f.open();
 const v=b.verify();
 assert.equal(v.valid,false);
 assert.equal(v.brokenAt,1);
 assert.equal(v.reason,'PAYLOAD_HASH_MISMATCH');
});
test('payload tampering without the matching hash is detected',t=>{
 const f=fixture(t),a=f.open();
 a.append(scope,'mission.started',{mission:'m1'});
 a.close();
 tamper(f.path,db=>db.prepare("UPDATE audit_entries SET payload='{\"mission\":\"m2\"}',payload_hash='"+'0'.repeat(64)+"' WHERE seq=1").run());
 const b=f.open();
 assert.equal(b.verify().valid,false);
});
test('rewriting an earlier entry breaks the chain forward',t=>{
 const f=fixture(t),a=f.open();
 a.append(scope,'mission.started',{mission:'m1'});
 a.append(scope,'mission.completed',{mission:'m1'});
 a.close();
 tamper(f.path,db=>db.prepare("UPDATE audit_entries SET event='mission.cancelled' WHERE seq=1").run());
 const b=f.open();
 const v=b.verify();
 assert.equal(v.valid,false);
 assert.equal(v.brokenAt,1);
});
test('storage refuses updates and deletes',t=>{
 const f=fixture(t),a=f.open();
 a.append(scope,'mission.started',{});
 a.close();
 const db=new DatabaseSync(f.path);
 assert.throws(()=>db.prepare("UPDATE audit_entries SET event='x' WHERE seq=1").run(),/AUDIT_APPEND_ONLY/);
 assert.throws(()=>db.prepare('DELETE FROM audit_entries WHERE seq=1').run(),/AUDIT_APPEND_ONLY/);
 db.close();
});
test('an entry signed with another key does not verify',t=>{
 const f=fixture(t);
 const a=f.open({key:Buffer.from('b'.repeat(32))});
 a.append(scope,'mission.started',{});
 a.close();
 const b=f.open();
 assert.equal(b.verify().valid,false);
});
test('invalid scope, event and payload are denied',t=>{
 const f=fixture(t),a=f.open();
 assert.throws(()=>a.append({actor:'alice'},'mission.started',{}),/INVALID_AUDIT_SCOPE/);
 assert.throws(()=>a.append(scope,'Mission Started',{}),/INVALID_AUDIT_EVENT/);
 assert.throws(()=>a.append(scope,'mission.started',{blob:'x'.repeat(70000)}),/INVALID_AUDIT_PAYLOAD/);
});
test('entries are readable per scope only',t=>{
 const f=fixture(t),a=f.open();
 a.append(scope,'mission.started',{mission:'m1'});
 a.append({actor:'bob',tenant:'acme'},'mission.started',{mission:'m2'});
 const mine=a.entries(scope);
 assert.equal(mine.length,1);
 assert.equal(mine[0].payload.mission,'m1');
 assert.equal(a.entries({actor:'bob',tenant:'acme'}).length,1);
});
test('audit head advances monotonically',t=>{
 const f=fixture(t),a=f.open();
 const h1=a.head();
 a.append(scope,'mission.started',{});
 const h2=a.head();
 assert.notEqual(h1,h2);
});
test('weak signing key is denied',()=>{
 assert.throws(()=>openAuditChain('/tmp/eternyx-audit-deny.sqlite',{key:Buffer.from('short')}),/INVALID_AUDIT_KEY/);
});
test('closed chain refuses further appends',t=>{
 const f=fixture(t),a=f.open();
 a.append(scope,'mission.started',{});
 a.close();
 const b=f.open();b.close();
 assert.throws(()=>b.append(scope,'mission.started',{}),/AUDIT_CLOSED/);
});
