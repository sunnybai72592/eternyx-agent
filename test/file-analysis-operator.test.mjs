import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,statSync,existsSync,symlinkSync,chmodSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {runFileAnalysisOperator,verifyFileAnalysisRecord,prepareFileAnalysisExport,publishFileAnalysis} from '../src/file-analysis-operator.mjs';
const cli=fileURLToPath(new URL('../src/file-analysis-cli.mjs',import.meta.url));
const source=(file,operation,query=null)=>({file,operation,query});
const request=()=>({eventId:'analysis',sources:[source('a.txt','text-profile'),source('b.txt','text-profile')]});
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'file-operator-'));
 writeFileSync(join(root,'a.txt'),'alpha beta');writeFileSync(join(root,'b.txt'),'gamma delta epsilon');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const destination=join(root,'evidence.json');
 const run=(review,extra={})=>runFileAnalysisOperator({mode:'local-rehearsal',root,request:request(),review,...extra});
 return {root,destination,run};
}
test('intake consent precedes any source hashing, then metadata and execution reviews are separate',async t=>{
 const f=fixture(t);let stages=[];
 const done=await f.run((stage,view,command)=>{
  stages.push(stage);
  if(stage==='intake')assert.equal(JSON.parse(view).metadataReadsBytes,true);
  if(stage==='source')assert.ok(!view.includes('alpha beta'));
  if(stage==='execution')assert.ok(view.includes('alpha beta'));
  return command;
 });
 assert.deepEqual(stages,['intake','source','execution']);assert.equal(done.state,'completed');
 assert.equal(done.summary.metrics.at(-1).output.sum,5);assert.equal(done.export,null);
 assert.ok(!JSON.stringify(done).includes('alpha beta'));assert.equal(done.summary.executionProven,false);
});
test('declining intake works even when selected files are absent; invalid selection rejected',async t=>{
 const f=fixture(t);rmSync(join(f.root,'a.txt'));
 assert.deepEqual(await f.run(()=> 'NO'),{state:'cancelled',summary:null,export:null});
 await assert.rejects(f.run(()=>{throw Error('unexpected');},{request:{eventId:'x',sources:[source('../bad','text-profile')]}}),/INVALID_FILE_OPERATOR_REQUEST/);
 await assert.rejects(runFileAnalysisOperator(),/LOCKED/);
});
test('declined source or execution review cannot produce analysis or evidence',async t=>{
 const f=fixture(t);
 for(const stop of ['source','execution']){
  const done=await f.run((stage,_,command)=>stage===stop?'NO':command,{destination:f.destination});
  assert.equal(done.state,'cancelled');assert.equal(done.summary,null);assert.equal(existsSync(f.destination),false);
 }
});
test('source mutation after metadata review denies execution',async t=>{
 const f=fixture(t);
 await assert.rejects(f.run((stage,_,command)=>{
  if(stage==='source')writeFileSync(join(f.root,'a.txt'),'changed');
  return command;
 }),/SOURCE_CHANGED/);
});
test('separate export approval, private atomic output, portable external-anchor verification',async t=>{
 const f=fixture(t);
 const no=await f.run((stage,_,command)=>stage==='export'?'NO':command,{destination:f.destination});
 assert.equal(no.state,'completed');assert.equal(no.export,null);assert.equal(existsSync(f.destination),false);
 const yes=await f.run((stage,_,command)=>command,{destination:f.destination});
 assert.equal(yes.export.exported,true);assert.equal(statSync(f.destination).mode&0o777,0o600);
 const record=JSON.parse(readFileSync(f.destination,'utf8'));
 assert.deepEqual(verifyFileAnalysisRecord(record,yes.summary.reviewHash),yes.summary);
 assert.throws(()=>verifyFileAnalysisRecord(record,'0'.repeat(64)),/INVALID_FILE_ANALYSIS_RECORD/);
 const tampered=structuredClone(record);tampered.result.sourceReceipts[0].content='changed';
 assert.throws(()=>verifyFileAnalysisRecord(tampered,yes.summary.reviewHash),/INVALID_FILE_ANALYSIS_RECORD/);
});
test('export cannot replace files or follow destination symlinks; wrong approval writes nothing',async t=>{
 const f=fixture(t);const yes=await f.run((_,__,command)=>command,{destination:f.destination});
 const record=JSON.parse(readFileSync(f.destination,'utf8')),anchor=yes.summary.reviewHash;
 const other=join(f.root,'other.json'),p=prepareFileAnalysisExport(record,anchor,other);
 assert.throws(()=>publishFileAnalysis({record,expectedHash:anchor,destination:other,exportHash:p.exportHash,confirmation:'EXPORT'}),/EXACT_EXPORT_REQUIRED/);
 assert.equal(existsSync(other),false);
 writeFileSync(other,'keep');
 const publish=()=>publishFileAnalysis({record,expectedHash:anchor,destination:other,exportHash:p.exportHash,confirmation:'EXPORT '+p.exportHash});
 assert.throws(publish);assert.equal(readFileSync(other,'utf8'),'keep');
 rmSync(other);symlinkSync(f.destination,other);assert.throws(publish);
 assert.ok(!readdirSync(f.root).some(x=>x.startsWith('.eternyx-analysis-')));
});
test('shared destination rejected before intake or source reads',async t=>{
 const f=fixture(t);chmodSync(f.root,0o755);
 try{await assert.rejects(f.run(()=>{throw Error('unexpected');},{destination:f.destination}),/PRIVATE_DESTINATION_REQUIRED/);}
 finally{chmodSync(f.root,0o700);}
});
test('CLI denies piped authority and verifies a completed exported record independently',async t=>{
 const f=fixture(t),input=join(f.root,'request.json');writeFileSync(input,JSON.stringify(request()));
 const exec=(...args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',input:'APPROVE\n',timeout:15000});
 const denied=exec('--local-rehearsal',f.root,input,f.destination);
 assert.equal(denied.status,1);assert.match(denied.stderr,/INTERACTIVE_APPROVAL_REQUIRED/);assert.equal(existsSync(f.destination),false);
 const yes=await f.run((_,__,command)=>command,{destination:f.destination});
 const verified=exec('--verify',yes.summary.reviewHash,f.destination);
 assert.equal(verified.status,0,verified.stderr);assert.deepEqual(JSON.parse(verified.stdout),yes.summary);
 assert.equal(exec('--verify','0'.repeat(64),f.destination).status,1);
 const link=join(f.root,'link.json');symlinkSync(f.destination,link);
 assert.equal(exec('--verify',yes.summary.reviewHash,link).status,1);
 writeFileSync(input,'x'.repeat(2*1024*1024+1));assert.equal(exec('--verify',yes.summary.reviewHash,input).status,1);
});
