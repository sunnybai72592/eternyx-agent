import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,existsSync,symlinkSync,chmodSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {runMediaFileInspection,verifyMediaFileRecord} from '../src/media-file-inspection.mjs';
const opts={skip:typeof process.getuid!=='function'||process.platform==='win32'};
function bmp(){
 const b=Buffer.alloc(58);b.write('BM');b.writeUInt32LE(58,2);b.writeUInt32LE(54,10);b.writeUInt32LE(40,14);b.writeInt32LE(1,18);b.writeInt32LE(1,22);b.writeUInt16LE(1,26);b.writeUInt16LE(24,28);b.writeUInt32LE(4,34);b[56]=255;return b;
}
function wav(){
 const b=Buffer.alloc(48);b.write('RIFF');b.writeUInt32LE(40,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(4,40);b.writeInt16LE(-1000,44);b.writeInt16LE(1000,46);return b;
}
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'media-files-')),root=join(dir,'sources'),out=join(dir,'reports'),requestFile=join(dir,'request.json'),output=join(out,'report.json');mkdirSync(root,{mode:0o700});mkdirSync(out,{mode:0o700});
 writeFileSync(join(root,'image.bmp'),bmp());writeFileSync(join(root,'audio.wav'),wav());
 const request={eventId:'mixed',sources:[{file:'image.bmp',format:'bmp24'},{file:'audio.wav',format:'wav16'}]};
 writeFileSync(requestFile,JSON.stringify(request));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const run=(review=(_,__,c)=>c,extra={})=>runMediaFileInspection({mode:'local-rehearsal',root,request,destination:{root:out,file:'report.json'},review,...extra});
 return {dir,root,out,request,requestFile,output,run};
}
test('1–3: mixed media intake precedes hashing, metadata review binds real image and waveform analysis',opts,async t=>{
 const {run,root}=fixture(t),stages=[];
 const r=await run((stage,view,command)=>{stages.push(stage);if(stage==='analysis'){const m=JSON.parse(view);assert.equal(m.sources.length,2);assert.equal(Object.hasOwn(m.sources[0],'base64'),false);}return command;});
 assert.deepEqual(stages,['intake','analysis','publication']);
 assert.equal(r.record.result.imageCount,1);assert.equal(r.record.result.audioCount,1);
 assert.deepEqual(r.record.result.reports[0].inspection.metrics.meanRgb,[255,0,0]);
 assert.equal(r.record.result.reports[1].inspection.metrics.channelStats[0].rms,1000);
 assert.equal(verifyMediaFileRecord(r.record,root,'mixed',r.record.reviewHash).verified,true);
});
test('4: declined intake does not read missing files; declined analysis and publication do not write',opts,async t=>{
 const {run,root,output}=fixture(t);rmSync(join(root,'image.bmp'));
 assert.equal((await run(()=>null)).state,'cancelled');writeFileSync(join(root,'image.bmp'),bmp());
 const no=await run((stage,_,c)=>stage==='analysis'?null:c);assert.equal(no.record,null);
 const result=await run((stage,_,c)=>stage==='publication'?null:c);assert.equal(result.state,'completed');assert.equal(result.publication,null);assert.equal(existsSync(output),false);
});
test('5: changed source after metadata review and invalid formats denied',opts,async t=>{
 const {run,root,output}=fixture(t);
 await assert.rejects(run((stage,_,c)=>{if(stage==='analysis'){const b=bmp();b[56]=0;writeFileSync(join(root,'image.bmp'),b);}return c;}),/SOURCE_CHANGED/);
 writeFileSync(join(root,'image.bmp'),Buffer.alloc(58));await assert.rejects(run(),/UNSUPPORTED_BMP/);assert.equal(existsSync(output),false);
});
test('6: path traversal, symlinks, nonprivate and nested destinations denied',opts,async t=>{
 const {run,root,out,request}=fixture(t);
 await assert.rejects(run(undefined,{request:{...request,sources:[{file:'../image.bmp',format:'bmp24'}]}}),/REQUEST/);
 await assert.rejects(run(undefined,{destination:{root,file:'report.json'}}),/DISTINCT_ROOTS/);
 chmodSync(out,0o755);await assert.rejects(run(),/PRIVATE_ROOT/);chmodSync(out,0o700);
 rmSync(join(root,'image.bmp'));symlinkSync(join(root,'audio.wav'),join(root,'image.bmp'));await assert.rejects(run(),/SOURCE_DENIED/);
});
test('7: original-byte offline verification rejects changed sources, anchors and forged metrics',opts,async t=>{
 const {run,root}=fixture(t),{record}=await run();
 assert.throws(()=>verifyMediaFileRecord(record,root,'other',record.reviewHash),/RECORD_DENIED/);
 const fake=structuredClone(record);fake.result.reports[0].inspection.metrics.meanRgb=[0,0,0];const {resultHash,...body}=fake.result;fake.result.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 assert.throws(()=>verifyMediaFileRecord(fake,root,'mixed',record.reviewHash),/RESULT_DENIED/);
 const b=bmp();b[56]=0;writeFileSync(join(root,'image.bmp'),b);assert.throws(()=>verifyMediaFileRecord(record,root,'mixed',record.reviewHash),/SOURCE_CHANGED/);
});
test('8: separate create-only publication is private and never overwrites',opts,async t=>{
 const {run,output}=fixture(t);
 const late=await run((stage,_,c)=>{if(stage==='publication')writeFileSync(output,'keep');return c;});
 assert.equal(late.publication.state,'failed');assert.equal(readFileSync(output,'utf8'),'keep');rmSync(output);
 const r=await run();assert.equal(r.publication.state,'completed');assert.equal(statSync(output).mode&0o777,0o600);
 assert.deepEqual(JSON.parse(readFileSync(output,'utf8')),r.record);
});
test('9: expiry and clock rollback fail closed',opts,async t=>{
 const {run}=fixture(t);let now=1000;
 await assert.rejects(run((stage,_,c)=>{if(stage==='analysis')now+=300000;return c;},{clock:()=>now}),/EXPIRED/);
 now=1000;await assert.rejects(run((stage,_,c)=>{if(stage==='intake')now--;return c;},{clock:()=>now}),/CLOCK/);
});
test('10: actual CLI refuses piped execution and verifies published result',opts,async t=>{
 const {run,root,out,requestFile,output}=fixture(t),cli=fileURLToPath(new URL('../src/media-file-cli.mjs',import.meta.url));
 const denied=spawnSync(process.execPath,[cli,'run',root,requestFile,out,'report.json'],{input:'yes\n',encoding:'utf8',timeout:10000});assert.equal(denied.status,1);assert.match(denied.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(output),false);
 const r=await run();const checked=spawnSync(process.execPath,[cli,'verify',root,output,'mixed',r.record.reviewHash],{encoding:'utf8',timeout:10000});
 assert.equal(checked.status,0,checked.stderr);assert.equal(JSON.parse(checked.stdout).verified,true);
});
