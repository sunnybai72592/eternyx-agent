import test from 'node:test';import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inspectMedia} from '../src/media-inspection.mjs';
import {createIntelligenceKernel,capabilityCatalog} from '../src/intelligence-kernel.mjs';
const bmp=()=>{const b=Buffer.alloc(62);b.write('BM');b.writeUInt32LE(62,2);b.writeUInt32LE(54,10);b.writeUInt32LE(40,14);b.writeInt32LE(2,18);b.writeInt32LE(1,22);b.writeUInt16LE(1,26);b.writeUInt16LE(24,28);b.writeUInt32LE(8,34);b[57]=255;b[58]=255;b[59]=255;return b;};
const wav=()=>{const b=Buffer.alloc(52);b.write('RIFF');b.writeUInt32LE(44,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(8,40);b.writeInt16LE(32767,46);b.writeInt16LE(-32768,48);return b;};
const media=(format,b)=>({format,base64:b.toString('base64')});
const scope={actor:'local',tenant:'local',businessId:'synthetic-store',sellerId:'synthetic-seller'};
const make=opts=>createIntelligenceKernel({mode:'local-rehearsal',scope,...opts});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const compute={objective:'Sum values',tasks:[{id:'one',tool:'math.sum',input:{values:[2,3]}}]};
const fixture=name=>JSON.parse(readFileSync(new URL('../examples/'+name+'.json',import.meta.url),'utf8'));
test('actual uncompressed bitmap pixel analysis',()=>{
 const r=inspectMedia(media('bmp24',bmp()));assert.deepEqual(r.metrics,{kind:'image',width:2,height:1,pixels:2,meanRgb:[128,128,128],darkPixels:1,brightPixels:1,semanticUnderstanding:false});assert.equal(r.contentHash.length,64);
});
test('actual PCM audio sample analysis',()=>{
 const r=inspectMedia(media('wav16',wav()));assert.equal(r.metrics.frames,4);assert.equal(r.metrics.channelStats[0].peak,32768);assert.equal(r.metrics.channelStats[0].zeroSamples,2);assert.equal(r.metrics.channelStats[0].clippedSamples,2);assert.equal(r.metrics.speechRecognized,false);
});
test('malformed and unsupported media denied',()=>{
 const b=bmp();b.writeUInt32LE(1,30);const w=wav();w.writeUInt16LE(3,20);
 for(const i of [media('bmp24',b),media('wav16',w),media('wav16',Buffer.alloc(12)),{format:'png',base64:'AAAA'},{format:'bmp24',base64:'AA'},{format:'bmp24',base64:Buffer.alloc(1048577).toString('base64')}])assert.throws(()=>inspectMedia(i),/INVALID_|UNSUPPORTED_/);
});
test('kernel default lock and static registry no remote actions',()=>{
 assert.throws(()=>createIntelligenceKernel(),/KERNEL_LOCKED/);const k=make();assert.equal(capabilityCatalog().filter(c=>c.mode==='local-reviewed').length,7);assert.throws(()=>k.prepare({eventId:'e',capability:'connect.remote',input:{}}),/CAPABILITY_LOCKED/);assert.throws(()=>k.prepare({eventId:'e',capability:'other',input:{}}),/CAPABILITY_LOCKED/);
 const c=k.catalog();c[0].mode='locked';assert.equal(k.catalog()[0].mode,'local-reviewed');
});
test('real reviewed execution across seven local engines',()=>{
 const k=make();const cases=[
 ['compute.mission',compute,r=>assert.equal(r.receipts[0].output.sum,5)],
 ['cyber.assess',fixture('security-snapshot'),r=>assert.equal(r.securityCertified,false)],
 ['enterprise.analyze',fixture('enterprise-snapshot'),r=>assert.equal(r.totals.grossMarginMinor,'3600')],
 ['commerce.reconcile',fixture('commerce-snapshot'),r=>assert.equal(r.totals.payoutDifferenceMinor,'200')],
 ['discovery.search',{sources:[{id:'s',title:'Note',content:'Steel corrosion'}],query:'steel',sourceIds:['s']},r=>assert.equal(r.matchingLines,1)],
 ['perception.inspect',media('bmp24',bmp()),r=>assert.equal(r.metrics.pixels,2)],
 ['cognitive.optimize',fixture('decision-problem'),r=>assert.equal(r.best.value,14)]];
 for(const [capability,input,check] of cases){const p=k.prepare({eventId:capability.replace('.','-'),capability,input});assert.equal(p.result,null);const r=k.execute(approve(p));assert.equal(r.state,'completed');assert.equal(r.result.externalActions,false);check(r.result.output);}
});
test('scope isolation and rejected unknown tool',()=>{
 const k=make();assert.throws(()=>k.prepare({eventId:'e',capability:'enterprise.analyze',input:{...fixture('enterprise-snapshot'),businessId:'other'}}),/SCOPE_DENIED/);
 assert.throws(()=>k.prepare({eventId:'e',capability:'commerce.reconcile',input:{...fixture('commerce-snapshot'),sellerId:'other'}}),/SCOPE_DENIED/);
 assert.throws(()=>k.prepare({eventId:'e',capability:'compute.mission',input:{...compute,tasks:[{id:'t',tool:'shell',input:{}}]}}),/TOOL_DENIED/);assert.equal(k.status().length,0);
});
test('exact one-time approval, immutable inputs and idempotent event',()=>{
 const k=make(),req={eventId:'e',capability:'compute.mission',input:structuredClone(compute)},p=k.prepare(req);
 assert.equal(k.prepare(req).id,p.id);req.input.tasks[0].input.values=[999];assert.throws(()=>k.prepare(req),/EVENT_CONFLICT/);
 p.manifest.input.tasks[0].input.values=[999];assert.throws(()=>k.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const r=k.execute(approve(p));assert.equal(r.result.output.receipts[0].output.sum,5);assert.throws(()=>k.execute(approve(p)),/INACTIVE/);
});
test('expiry cancellation failure and bounded retention',()=>{
 let t=100;const k=make({clock:()=>t,maxRuns:3});const req={eventId:'e',capability:'compute.mission',input:compute},p=k.prepare(req);t+=300000;assert.throws(()=>k.execute(approve(p)),/INACTIVE/);assert.equal(k.inspect(p.id).state,'expired');
 const q=k.prepare({...req,eventId:'f'});k.cancel(q.id);assert.throws(()=>k.execute(approve(q)),/INACTIVE/);
 const m=k.prepare({eventId:'g',capability:'perception.inspect',input:{format:'bmp24',base64:'AAAA'}});assert.equal(k.execute(approve(m)).state,'failed');assert.throws(()=>k.prepare({...req,eventId:'h'}),/CAPACITY/);
});
test('lossy JSON rejected',()=>{
 const k=make();for(const input of [{x:undefined},{x:NaN},{x:Array(1)},{x:new Date()}])assert.throws(()=>k.prepare({eventId:'x',capability:'perception.inspect',input}),/INVALID_KERNEL_INPUT/);
});
