import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync,chmodSync,symlinkSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openMemoryStore} from '../src/memory.mjs';
import {openCognitiveMemory,RETENTION_CONSENT} from '../src/cognitive-memory.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {runMissionOperator} from '../src/cognitive-mission-operator.mjs';
import {sealMissionEvidence,verifySealedMissionEvidence,evidenceHash} from '../src/sealed-cognitive-evidence.mjs';
import {runSealedOperator} from '../src/sealed-cognitive-operator.mjs';
const scope={actor:'local-operator',tenant:'local'},claim={subject:'a',predicate:'state',object:'ready'};
const problem={strategy:{baseline:{budget:1,options:[{id:'a',cost:1,value:3,required:false,dependsOn:[]}],conflicts:[]},scenarios:[{id:'stress',budget:1,overrides:[]}]},gates:[{optionId:'a',claim,minimumEffectBps:5000,causalModel:{nodes:[{id:'X',kind:'root',probabilityTrueBps:0},{id:'Y',kind:'mechanism',parents:['X'],table:[false,true]}],evidence:[{id:'X',value:false}],interventions:[{id:'X',value:true}],target:'Y'}}]};
const ref=s=>({id:s.id,revision:s.revision});
const approve=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const posix=typeof process.getuid==='function';
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'sealed-cognitive-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const [m,d,q,file,keyFile,output]=['memory.sqlite','decision.sqlite','mission.sqlite','request.json','key.bin','sealed.json'].map(x=>join(dir,x));
 const key=randomBytes(32);writeFileSync(keyFile,key,{mode:0o600});
 const store=openMemoryStore(m),mem=store.scope(scope),ledger=openCognitiveMemory(d,{mode:'offline-review',scope,memoryStore:store});
 const s=mem.save({kind:'knowledge',title:'Claims',body:JSON.stringify({type:'signed-claims-v1',origin:'inspection',claims:[{...claim,polarity:'supports'}]})});
 const n=mem.save({kind:'knowledge',title:'Counts',body:'{"type":"integer-series","unit":"items","values":[2,5]}'});
 const p=ledger.prepare({eventId:'decision',refs:[ref(s)],problem,consent:CONTEXT_CONSENT,retentionConsent:RETENTION_CONSENT});
 ledger.execute(approve(p));ledger.close();store.close();
 writeFileSync(file,JSON.stringify({eventId:'mission',decisionEventId:'decision',objective:'Private synthetic mission',mappings:[{optionId:'a',goal:'numeric_summary',refs:[ref(n)],query:null}]}));
 const run=(command,arg)=>runMissionOperator([command,m,d,q,arg],{write:()=>{},ask:async prompt=>prompt.slice(5)});
 const review=await run('prepare',file);await run('approve','mission');const packet=await run('export','mission');
 const anchor={...scope,eventId:'mission',reviewHash:review.reviewHash};
 const args=['seal',m,d,q,'mission',review.reviewHash,keyFile,output],verifyArgs=['verify',output,'mission',review.reviewHash,keyFile];
 return {dir,key,keyFile,output,packet,anchor,args,verifyArgs};
}
test('1–3: actual mission roundtrip, random nonces, private metadata and exact anchor',async t=>{
 const {packet,anchor,key}=await fixture(t);
 const a=sealMissionEvidence(packet,anchor,key),b=sealMissionEvidence(packet,anchor,key);
 assert.notEqual(a.nonce,b.nonce);assert.notEqual(a.ciphertext,b.ciphertext);
 assert.equal(JSON.stringify(a).includes('Private synthetic mission'),false);assert.equal(Object.hasOwn(a,'eventId'),false);
 assert.equal(verifySealedMissionEvidence(a,anchor,key).verified,true);
 for(const changed of [{...anchor,actor:'other'},{...anchor,tenant:'other'},{...anchor,eventId:'other'},{...anchor,reviewHash:'0'.repeat(64)}])assert.throws(()=>verifySealedMissionEvidence(a,changed,key),/AUTH_FAILED/);
});
test('4: wrong key, modified authenticated fields and malformed encodings deny',async t=>{
 const {packet,anchor,key}=await fixture(t),a=sealMissionEvidence(packet,anchor,key);
 assert.throws(()=>verifySealedMissionEvidence(a,anchor,randomBytes(32)),/AUTH_FAILED/);
 for(const field of ['nonce','tag','ciphertext']){
  const bytes=Buffer.from(a[field],'base64url');bytes[0]^=1;
  assert.throws(()=>verifySealedMissionEvidence({...a,[field]:bytes.toString('base64url')},anchor,key),/AUTH_FAILED/);
 }
 assert.throws(()=>verifySealedMissionEvidence({...a,tag:a.tag+'='},anchor,key),/FORMAT/);
 assert.throws(()=>sealMissionEvidence(packet,anchor,Buffer.alloc(31)),/KEY/);
});
test('5: semantically changed packet with recalculated digest denied before sealing',async t=>{
 const {packet,anchor,key}=await fixture(t);packet.result.missionResult.selectedIds=['forged'];
 const {packageHash,...body}=packet;packet.packageHash=evidenceHash(body);
 assert.throws(()=>sealMissionEvidence(packet,anchor,key),/PACKAGE/);
});
test('6–8: distinct export and publication approvals, private atomic create-only delivery, offline metadata-only verification',{skip:!posix},async t=>{
 const {args,verifyArgs,output,anchor}=await fixture(t),messages=[];
 const run=ask=>runSealedOperator(args,{write:x=>messages.push(JSON.parse(x)),ask});
 assert.equal((await run(async()=>null)).published,false);assert.equal(existsSync(output),false);
 assert.equal((await run(async p=>p.startsWith('Type EXPORT')?p.slice(5):null)).published,false);assert.equal(existsSync(output),false);
 const done=await run(async p=>p.slice(5));assert.equal(done.published,true);assert.equal(statSync(output).mode&0o777,0o600);
 const bytes=readFileSync(output);assert.equal(bytes.includes(Buffer.from('Private synthetic mission')),false);
 assert.equal(messages.some(m=>Object.hasOwn(m,'manifest')||Object.hasOwn(m,'result')),false);
 const verified=await runSealedOperator(verifyArgs,{write:()=>{}});assert.equal(verified.verified,true);assert.equal(verified.reviewHash,anchor.reviewHash);assert.equal(verified.currentEvidence,'not_checked');
 await assert.rejects(run(async p=>p.slice(5)),/EXISTS/);assert.deepEqual(readFileSync(output),bytes);
});
test('9: key permissions, symlink, wrong anchor and output collision deny',{skip:!posix},async t=>{
 const {args,keyFile,output,dir}=await fixture(t),run=a=>runSealedOperator(a,{write:()=>{},ask:async p=>p.slice(5)});
 chmodSync(keyFile,0o644);await assert.rejects(run(args),/PRIVATE_FILE/);chmodSync(keyFile,0o600);
 const alias=join(dir,'alias');symlinkSync(keyFile,alias);const changed=[...args];changed[6]=alias;
 await assert.rejects(run(changed),/ELOOP/);
 const wrong=[...args];wrong[5]='0'.repeat(64);await assert.rejects(run(wrong),/ANCHOR_MISMATCH/);
 await assert.rejects(runSealedOperator(args,{write:()=>{},ask:async p=>{if(p.startsWith('Type SEAL'))writeFileSync(output,'keep');return p.slice(5);}}),/EXISTS/);
 assert.equal(readFileSync(output,'utf8'),'keep');
});
test('10: executable refuses piped sealing and independently verifies encrypted file',{skip:!posix},async t=>{
 const {args,verifyArgs,output}=await fixture(t),cli=fileURLToPath(new URL('../src/sealed-cognitive-cli.mjs',import.meta.url));
 const denied=spawnSync(process.execPath,[cli,...args],{input:'yes\n',encoding:'utf8',timeout:10000});assert.equal(denied.status,1);assert.match(denied.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(output),false);
 await runSealedOperator(args,{write:()=>{},ask:async p=>p.slice(5)});
 const checked=spawnSync(process.execPath,[cli,...verifyArgs],{encoding:'utf8',timeout:10000});assert.equal(checked.status,0,checked.stderr);assert.equal(JSON.parse(checked.stdout).verified,true);
});
