import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {parseOcrTsv,createLocalOcrSession,verifyOcrRecord} from '../src/local-ocr.mjs';
const scope={actor:'owner',tenant:'local'};
const header='level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n';
const page='1\t1\t0\t0\t0\t0\t0\t0\t100\t100\t-1\t\n';
const word='5\t1\t1\t1\t1\t1\t10\t20\t30\t10\t96.25\tHello\n';
const tsv=header+page+word;
const available=existsSync('/usr/bin/tesseract')&&existsSync('/usr/share/tesseract-ocr/5/tessdata/eng.traineddata');
function bmp(top=false){
 const w=100,h=100,stride=w*3,b=Buffer.alloc(54+stride*h,255);b.fill(0,0,54);b.write('BM');b.writeUInt32LE(b.length,2);b.writeUInt32LE(54,10);b.writeUInt32LE(40,14);b.writeInt32LE(w,18);b.writeInt32LE(top?-h:h,22);b.writeUInt16LE(1,26);b.writeUInt16LE(24,28);b.writeUInt32LE(stride*h,34);
 return {format:'bmp24',base64:b.toString('base64')};
}
const make=opts=>createLocalOcrSession({mode:'local-rehearsal',scope,...opts});
const req=(input=bmp())=>({eventId:'scan',input});
const approve=r=>({reviewHash:r.reviewHash,confirmation:'EXTRACT_TEXT '+r.reviewHash});
test('strict TSV parser extracts word geometry and confidence',()=>{
 assert.deepEqual(parseOcrTsv(tsv,100,100),[{block:1,paragraph:1,line:1,word:1,left:10,top:20,width:30,height:10,confidenceBasisPoints:9625,text:'Hello'}]);
});
test('blank page is a valid empty extraction',()=>assert.deepEqual(parseOcrTsv(header+page,100,100),[]));
test('rejects invalid headers, geometry, confidence and control text',()=>{
 for(const raw of [tsv.replace('level','wrong'),tsv.replace('\t30\t10\t96','\t100\t10\t96'),tsv.replace('96.25','101'),tsv.replace('Hello','bad\u001b'),tsv.trimEnd()])assert.throws(()=>parseOcrTsv(raw,100,100));
});
test('rejects duplicate word identifiers and oversized output',()=>{
 assert.throws(()=>parseOcrTsv(tsv+word,100,100),/DUPLICATE_WORD/);
 assert.throws(()=>parseOcrTsv('x'.repeat(131073),100,100),/INVALID_TSV/);
});
test('default locked, fixed command configuration and source restrictions',()=>{
 assert.throws(()=>createLocalOcrSession(),/LOCKED/);assert.throws(()=>make({language:'--help'}),/CONFIG/);assert.throws(()=>make({layout:'shell'}),/CONFIG/);
 const h=make();assert.throws(()=>h.prepare({actor:'other',tenant:'local'},req()),/SCOPE/);
 assert.throws(()=>h.prepare(scope,req({format:'wav16',base64:'AAAA'})),/IMAGE_REQUIRED/);h.close();
});
test('lossless orientation conversion binds exact transport hash and excludes raw image',()=>{
 const a=make(),b=make(),p=a.prepare(scope,req()),q=b.prepare(scope,req(bmp(true)));
 assert.equal(p.manifest.source.transportHash,q.manifest.source.transportHash);assert.notEqual(p.manifest.source.contentHash,q.manifest.source.contentHash);
 assert.ok(!JSON.stringify(p).includes('base64'));assert.equal(p.manifest.config.engine,'tesseract-fixed-posix-v1');a.close();b.close();
});
test('exact approval, expiry and cancellation deny execution',async()=>{
 let time=1000;const h=make({clock:()=>time}),p=h.prepare(scope,req());
 await assert.rejects(h.execute(scope,{...approve(p),confirmation:'APPROVE'}),/APPROVAL/);
 time+=300000;assert.equal(h.inspect(scope).state,'expired');await assert.rejects(h.execute(scope,approve(p)),/INACTIVE/);h.close();
 const k=make(),q=k.prepare(scope,req());assert.equal(k.cancel(scope).state,'cancelled');await assert.rejects(k.execute(scope,approve(q)),/INACTIVE/);k.close();
});
test('real installed Tesseract blank page execution and independently anchored verification',{skip:!available},async()=>{
 const h=make(),input=bmp(),p=h.prepare(scope,req(input));try{
  const done=await h.execute(scope,approve(p));assert.equal(done.state,'completed');assert.equal(done.result.recognition.statistics.recognizedWords,0);
  const args={manifest:done.manifest,result:done.result,input,scope,expectedReviewHash:p.reviewHash};assert.equal(verifyOcrRecord(args),true);
  assert.equal(verifyOcrRecord({...args,input:bmp(true)}),false);assert.equal(verifyOcrRecord({...args,expectedReviewHash:'0'.repeat(64)}),false);
  const fake=structuredClone(done.result);fake.recognition.statistics.recognizedWords=2;const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
  assert.equal(verifyOcrRecord({...args,result:fake}),false);
  await assert.rejects(h.execute(scope,approve(p)),/INACTIVE/);
 }finally{h.close();}
});
test('real installed engine failure cannot publish partial text or replay',{skip:!available},async()=>{
 const h=make({language:'zzz'}),p=h.prepare(scope,req());try{
  await assert.rejects(h.execute(scope,approve(p)),/OCR_ENGINE_FAILED/);assert.equal(h.inspect(scope).state,'failed');assert.equal(h.inspect(scope).result,null);
  await assert.rejects(h.execute(scope,approve(p)),/INACTIVE/);
 }finally{h.close();}
});
test('single page and bounded source admission',()=>{
 const h=make(),input=bmp(),b=Buffer.from(input.base64,'base64');b.writeInt32LE(513,18);
 assert.throws(()=>h.prepare(scope,req({...input,base64:b.toString('base64')})),/MEDIA_DIMENSIONS/);
 h.prepare(scope,req());assert.throws(()=>h.prepare(scope,req()),/CAPACITY/);h.close();
});
