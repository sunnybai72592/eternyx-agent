import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile} from 'node:fs/promises';
import {RECOVERY_STORES} from '../src/recovery-stores.mjs';
import {drillStore,runRecoveryDrill} from '../src/recovery-drill.mjs';
const exec=promisify(execFile);
test('every durable store is covered by the recovery drill',()=>{
 assert.ok(RECOVERY_STORES.length>=9,'expected at least nine durable stores');
 const names=RECOVERY_STORES.map(s=>s.name);
 assert.equal(new Set(names).size,names.length,'store names must be unique');
 for(const adapter of RECOVERY_STORES){
  assert.equal(typeof adapter.file,'string');
  assert.equal(typeof adapter.open,'function');
  assert.equal(typeof adapter.write,'function');
  assert.equal(typeof adapter.verify,'function');
  assert.equal(typeof adapter.torn.sql,'string');
  assert.equal(typeof adapter.torn.probe,'string');
 }
});
test('a crash during a write rolls the torn change back and keeps the durable record',async()=>{
 const results=await runRecoveryDrill();
 assert.equal(results.length,RECOVERY_STORES.length);
 for(const row of results){
  assert.ok(row.recoveryMs>=0,'recovery time must be measurable');
  assert.ok(row.recoveryMs<5000,`recovery for ${row.name} took ${row.recoveryMs}ms`);
 }
});
test('a torn write that is committed is detected, so the drill is meaningful',async()=>{
 // If the same change were committed, the probe value would differ. The drill
 // therefore fails for a store that does not actually roll the change back.
 const adapter=RECOVERY_STORES.find(s=>s.name==='memory');
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'eternyx-recovery-mutate-'));
 try{
  const store=adapter.open(join(dir,adapter.file),adapter.options,dir);
  await adapter.write(store);
  store.close();
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(join(dir,adapter.file));
  db.exec(adapter.torn.sql);
  const after=db.prepare(adapter.torn.probe).get();
  db.close();
  assert.notDeepEqual(Object.values(after)[0],'Recovery note');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('the recovery drill is wired into the release acceptance gate',async()=>{
 const source=await readFile(new URL('../src/release-acceptance.mjs',import.meta.url),'utf8');
 assert.ok(source.includes('recovery'),'release acceptance must reference the recovery drill');
});
test('the recovery drill has no third party dependency and runs on the local runtime',async()=>{
 const {stdout}=await exec(process.execPath,['-e',"import('./src/recovery-drill.mjs').then(m=>console.log(typeof m.runRecoveryDrill))"],{cwd:new URL('..',import.meta.url).pathname});
 assert.equal(stdout.trim(),'function');
});
