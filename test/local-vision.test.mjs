import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {inflateSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {createLocalVisionSession,verifyVisionRecord} from '../src/local-vision.mjs';
const scope={actor:'owner',tenant:'local'},model='fixture:vision';
const answer={description:'Two colored pixels',observations:['Red and green'],uncertainty:'Synthetic response, not actual inference'};
function bmp(top=false){
 const b=Buffer.alloc(62);b.write('BM');b.writeUInt32LE(b.length,2);b.writeUInt32LE(54,10);b.writeUInt32LE(40,14);b.writeInt32LE(2,18);b.writeInt32LE(top?-1:1,22);b.writeUInt16LE(1,26);b.writeUInt16LE(24,28);b.writeUInt32LE(8,34);b[56]=255;b[58]=255;
 return {format:'bmp24',base64:b.toString('base64')};
}
const request=(input=bmp())=>({eventId:'image',question:'Describe visible colors',input});
const approve=r=>({reviewHash:r.reviewHash,confirmation:'SEND_IMAGE '+r.reviewHash});
const response=(over={})=>({model,done:true,done_reason:'stop',message:{role:'assistant',content:JSON.stringify(answer)},...over});
function pngData(b){
 assert.deepEqual([...b.subarray(0,8)],[137,80,78,71,13,10,26,10]);
 const chunks=[];let i=8;
 while(i<b.length){const n=b.readUInt32BE(i),type=b.toString('ascii',i+4,i+8);chunks.push([type,b.subarray(i+8,i+8+n)]);i+=12+n;}
 assert.deepEqual(chunks.map(c=>c[0]),['IHDR','IDAT','IEND']);
 assert.equal(chunks[0][1].readUInt32BE(0),2);assert.equal(chunks[0][1].readUInt32BE(4),1);
 return [...inflateSync(chunks[1][1])];
}
async function fixture(t,handler,opts={}){
 let calls=0,payload;
 const server=http.createServer((req,res)=>{
  calls++;assert.equal(req.method,'POST');assert.equal(req.url,'/api/chat');
  const chunks=[];req.on('data',c=>chunks.push(c));req.on('end',()=>{
   payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));
   if(handler)handler(res,payload);else res.end(JSON.stringify(response()));
  });
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const h=createLocalVisionSession({mode:'local-rehearsal',scope,model,port:server.address().port,...opts});
 t.after(async()=>{h.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 return {h,calls:()=>calls,payload:()=>payload};
}
test('default locked and rejects remote-style models, foreign scope and unsupported media',()=>{
 assert.throws(()=>createLocalVisionSession(),/LOCKED/);
 assert.throws(()=>createLocalVisionSession({mode:'local-rehearsal',scope,model:'remote:vision'}),/CONFIG/);
 const h=createLocalVisionSession({mode:'local-rehearsal',scope,model});
 assert.throws(()=>h.prepare({actor:'other',tenant:'local'},request()),/SCOPE/);
 assert.throws(()=>h.prepare(scope,request({format:'wav16',base64:'AAAA'})),/IMAGE_REQUIRED/);
 h.close();
});
test('review binds source and PNG transport digests; preparation does not contact model',async t=>{
 const f=await fixture(t),p=f.h.prepare(scope,request());
 assert.equal(p.state,'awaiting_review');assert.equal(p.manifest.source.width,2);assert.equal(p.manifest.source.transportFormat,'png-rgb8');
 assert.ok(!JSON.stringify(p).includes('base64'));assert.equal(f.calls(),0);
 await assert.rejects(f.h.execute(scope,{...approve(p),confirmation:'APPROVE '+p.reviewHash}),/APPROVAL/);assert.equal(f.calls(),0);
});
test('actual loopback request sends lossless RGB PNG and strict prompt without tools',async t=>{
 const f=await fixture(t),p=f.h.prepare(scope,request()),done=await f.h.execute(scope,approve(p));
 const body=f.payload(),png=Buffer.from(body.messages[1].images[0],'base64');
 assert.deepEqual(pngData(png),[0,255,0,0,0,255,0]);
 assert.equal(createHash('sha256').update(png).digest('hex'),p.manifest.source.transportHash);
 assert.equal(body.messages[1].content,request().question);assert.equal(body.stream,false);assert.equal(body.model,model);assert.ok(!Object.hasOwn(body,'tools'));
 assert.equal(done.state,'completed');assert.equal(done.result.measured.inspection.metrics.meanRgb[0],128);
 assert.deepEqual(done.result.interpretation.answer,answer);assert.equal(done.result.interpretation.semanticAccuracyVerified,false);
 assert.equal(done.result.modelServerEgressVerified,false);
});
test('top-down BMP and bottom-up BMP generate same transport pixels but distinct source digests',()=>{
 const make=()=>createLocalVisionSession({mode:'local-rehearsal',scope,model});
 const a=make(),b=make(),x=a.prepare(scope,request(bmp())),y=b.prepare(scope,request(bmp(true)));
 assert.equal(x.manifest.source.transportHash,y.manifest.source.transportHash);assert.notEqual(x.manifest.source.contentHash,y.manifest.source.contentHash);a.close();b.close();
});
test('one-use execution and detached review; offline image and receipt consistency',async t=>{
 const f=await fixture(t),input=bmp(),original=structuredClone(input),p=f.h.prepare(scope,request(input));
 input.base64='changed';const anchor=p.reviewHash;p.manifest.question='changed';
 const done=await f.h.execute(scope,approve(p));assert.equal(f.calls(),1);
 const v={manifest:done.manifest,result:done.result,input:original,scope,expectedReviewHash:anchor};
 assert.equal(verifyVisionRecord(v),true);assert.equal(verifyVisionRecord({...v,input:bmp(true)}),false);
 assert.equal(verifyVisionRecord({...v,expectedReviewHash:'0'.repeat(64)}),false);
 const fake=structuredClone(done.result);fake.measured.inspection.metrics.width=9;
 const {resultHash,...rest}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(rest)).digest('hex');
 assert.equal(verifyVisionRecord({...v,result:fake}),false);
 await assert.rejects(f.h.execute(scope,approve(p)),/INACTIVE/);
});
test('redirect is not followed and failed inference cannot replay',async t=>{
 const f=await fixture(t,res=>{res.writeHead(302,{Location:'http://127.0.0.1:1/'});res.end();});
 const p=f.h.prepare(scope,request());await assert.rejects(f.h.execute(scope,approve(p)),/HTTP_ERROR/);
 assert.equal(f.h.inspect(scope).state,'failed');assert.equal(f.h.inspect(scope).result,null);await assert.rejects(f.h.execute(scope,approve(p)),/INACTIVE/);assert.equal(f.calls(),1);
});
test('rejects wrong model, truncated result and tool call injection',async t=>{
 for(const value of [response({model:'other:vision'}),response({done_reason:'length'}),response({message:{role:'assistant',content:JSON.stringify(answer),tool_calls:[{function:{name:'shell'}}]}})]){
  const f=await fixture(t,res=>res.end(JSON.stringify(value))),p=f.h.prepare(scope,request());
  await assert.rejects(f.h.execute(scope,approve(p)),/INVALID_RESPONSE/);assert.equal(f.h.inspect(scope).result,null);
 }
});
test('rejects malformed or authority-bearing answer schema and oversized response',async t=>{
 for(const [raw,error] of [[JSON.stringify(response({message:{role:'assistant',content:'not JSON'}})),/INVALID_ANSWER/],[JSON.stringify(response({message:{role:'assistant',content:JSON.stringify({...answer,execute:true})}})),/INVALID_ANSWER/],['x'.repeat(131073),/RESPONSE_LIMIT/]]){
  const f=await fixture(t,res=>res.end(raw)),p=f.h.prepare(scope,request());await assert.rejects(f.h.execute(scope,approve(p)),error);
 }
});
test('timeout fails without accepting incomplete output',async t=>{
 const f=await fixture(t,()=>{}, {timeoutMs:50}),p=f.h.prepare(scope,request());await assert.rejects(f.h.execute(scope,approve(p)),/TIMEOUT/);
 assert.equal(f.h.inspect(scope).result,null);
});
test('expiry and cancellation deny network inference',async t=>{
 let time=1000;const f=await fixture(t,undefined,{clock:()=>time}),p=f.h.prepare(scope,request());
 time+=300000;assert.equal(f.h.inspect(scope).state,'expired');await assert.rejects(f.h.execute(scope,approve(p)),/INACTIVE/);assert.equal(f.calls(),0);
 const g=await fixture(t),q=g.h.prepare(scope,request());assert.equal(g.h.cancel(scope).state,'cancelled');await assert.rejects(g.h.execute(scope,approve(q)),/INACTIVE/);assert.equal(g.calls(),0);
});
