import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,realpathSync,writeFileSync,existsSync,readFileSync,symlinkSync,chmodSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {openMemoryStore} from '../src/memory.mjs';
import {runSpecialistConsole,parseSpecialistArgs,specialistOperatorScope as scope,verifySpecialistOperatorRecord} from '../src/specialist-console.mjs';
const supported=typeof process.getuid==='function';
function fixture(t){
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'specialist-cli-')),memory=join(dir,'memory.sqlite'),missions=join(dir,'missions.sqlite'),input=join(dir,'input.json'),ledger=join(dir,'ledger.sqlite'),out=join(dir,'out');
 mkdirSync(out,{mode:0o700});const m=openMemoryStore(memory),mem=m.scope(scope),a=mem.save({kind:'knowledge',title:'Quantities',body:'{"type":"integer-series","unit":"items","values":[3,7]}'});
 const b=mem.save({kind:'note',title:'Text',body:'alpha beta'});
 m.close();chmodSync(memory,0o600);
 const request={eventId:'mission',objective:'Review inventory \u202e',candidates:[{id:'a',goal:'numeric_summary',refs:[{id:a.id,revision:a.revision}],query:null,cost:1,value:5,required:true,dependsOn:[]},{id:'b',goal:'text_profile',refs:[{id:b.id,revision:b.revision}],query:null,cost:1,value:3,required:false,dependsOn:['a']}],policy:{budget:2,taskLimit:2,specialistLimits:{quantitative:2,tabular:0,linguistic:2}},conflicts:[],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'};
 writeFileSync(input,JSON.stringify(request),{mode:0o600});
 const rows=[],run=(action,arg,...tail)=>runSpecialistConsole(['--local-rehearsal',action,memory,missions,...(arg===undefined?[]:[arg]),...tail],{write:s=>rows.push(s),ask:async command=>command});
 const prepare=async()=>{const r=await run('prepare',input);assert.equal(r.state,'awaiting_review');assert.equal(statSync(missions).mode&0o077,0);return r;};
 const execute=async()=>{await prepare();return run('execute','mission');};
 const call=(action,arg,ask)=>runSpecialistConsole(['--local-rehearsal',action,memory,missions,arg],{write:s=>rows.push(s),ask});
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return {dir,memory,missions,input,ledger,out,a,b,request,rows,run,prepare,execute,call};
}
test('catalog and command grammar are locked and bounded',async()=>{
 const r=await runSpecialistConsole(['--local-rehearsal','catalog'],{write:()=>{}});assert.equal(r.specialists.length,3);
 assert.throws(()=>parseSpecialistArgs(['catalog']),/LOCKED/);assert.throws(()=>parseSpecialistArgs(['--local-rehearsal','shell']),/USAGE/);
});
test('preview shows exact allocation without creating mission database',{skip:!supported},async t=>{
 const f=fixture(t),r=await f.run('preview',f.input);assert.equal(r.retained,false);assert.equal(r.executionAuthorized,false);assert.equal(r.manifest.decision.best.tasks,2);assert.equal(existsSync(f.missions),false);
 assert.ok(f.rows.at(-1).includes('\\u202e'));assert.ok(!f.rows.at(-1).includes('\u202e'));
});
test('declined retention creates no database',{skip:!supported},async t=>{
 const f=fixture(t),r=await f.call('prepare',f.input,async()=>null);assert.equal(r.state,'declined');assert.equal(existsSync(f.missions),false);
});
test('retention rejects changed evidence between review and persistence',{skip:!supported},async t=>{
 const f=fixture(t);
 await assert.rejects(f.call('prepare',f.input,async command=>{const m=openMemoryStore(f.memory);try{m.scope(scope).update(f.b.id,f.b.revision,{kind:'note',title:f.b.title,body:'changed'});}finally{m.close();}return command;}));
 // A dedicated empty store may have been initialized, but no retained mission exists.
 if(existsSync(f.missions)){assert.equal(statSync(f.missions).mode&0o077,0);assert.deepEqual((await f.run('list')).records,[]);}
});
test('list filters, status, review and execution show persistent verified result',{skip:!supported},async t=>{
 const f=fixture(t);await f.prepare();assert.equal((await f.run('status')).remaining,15);assert.equal((await f.run('list','awaiting_review')).records.length,1);
 assert.equal((await f.run('review','mission')).manifest.mission.decision.best.value,8);
 const d=await f.run('execute','mission');assert.equal(d.state,'completed');assert.equal((await f.run('list','completed')).records.length,1);
 assert.equal((await f.run('assess','mission')).currentEvidence,'matches_reviewed_inputs');await assert.rejects(f.run('execute','mission'),/INACTIVE/);
});
test('wrong confirmation leaves review pending, exact cancellation terminates',{skip:!supported},async t=>{
 const f=fixture(t);await f.prepare();assert.equal((await f.call('execute','mission',async()=> 'yes')).state,'declined');
 assert.equal((await f.run('inspect','mission')).state,'awaiting_review');assert.equal((await f.run('cancel','mission')).state,'cancelled');
 await assert.rejects(f.run('recover','mission'),/INACTIVE/);
});
test('portable verification rejects reworked allocation and foreign scope',{skip:!supported},async t=>{
 const f=fixture(t);await f.execute();const r=await f.run('export','mission');assert.equal(verifySpecialistOperatorRecord(r).consistent,true);
 const path=join(f.dir,'receipt.json');writeFileSync(path,JSON.stringify(r),{mode:0o600});
 assert.equal((await runSpecialistConsole(['--local-rehearsal','verify',path],{write:()=>{}})).executionProven,false);
 const bad=structuredClone(r);bad.result.missionResult.allocation.value=99;assert.throws(()=>verifySpecialistOperatorRecord(bad),/RECORD_DENIED/);
});
test('freshness assessment detects removed evidence without falsifying historical receipt',{skip:!supported},async t=>{
 const f=fixture(t);await f.execute();const m=openMemoryStore(f.memory);try{m.scope(scope).remove(f.b.id,f.b.revision);}finally{m.close();}
 assert.equal((await f.run('assess','mission')).currentEvidence,'stale_or_unavailable');assert.equal(verifySpecialistOperatorRecord(await f.run('export','mission')).consistent,true);
});
test('separate report approval creates one report and reuses historical record',{skip:!supported},async t=>{
 const f=fixture(t);await f.execute();
 const args=['--local-rehearsal','publish',f.memory,f.missions,'mission',f.ledger,f.out,'publication'];
 const declined=await runSpecialistConsole(args,{write:()=>{},ask:async()=>null});assert.equal(declined.state,'declined');assert.equal(existsSync(join(f.out,'report.json')),false);
 chmodSync(f.ledger,0o600);const d=await f.run('publish','mission',f.ledger,f.out,'publication');assert.equal(d.state,'completed');
 const r=JSON.parse(readFileSync(join(f.out,'report.json'),'utf8'));assert.equal(r.missionResult.missionResult.allocation.value,8);
 assert.equal((await f.run('publish','mission',f.ledger,f.out,'publication')).state,'completed');
});
test('actual CLI rejects noninteractive mutation before opening store; private paths reject aliases',{skip:!supported},async t=>{
 const f=fixture(t),cli=new URL('../src/specialist-cli.mjs',import.meta.url);
 const result=spawnSync(process.execPath,[cli.pathname,'--local-rehearsal','prepare',f.memory,f.missions,f.input],{input:'yes\n',encoding:'utf8',timeout:10000});
 assert.equal(result.status,1);assert.match(result.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(f.missions),false);
 const catalog=spawnSync(process.execPath,[cli.pathname,'--local-rehearsal','catalog'],{encoding:'utf8',timeout:10000});assert.equal(catalog.status,0,catalog.stderr);assert.equal(JSON.parse(catalog.stdout).specialists.length,3);
 const alias=join(f.dir,'alias.sqlite');symlinkSync(f.memory,alias);
 await assert.rejects(runSpecialistConsole(['--local-rehearsal','preview',alias,f.missions,f.input],{write:()=>{}}),/PRIVATE_FILE/);
});
