import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {analyzeMedia,createMediaAnalysisSession,verifyMediaAnalysis} from '../src/media-analysis.mjs';
const scope={actor:'owner',tenant:'local'};
function bmp(rows,topDown=false){
 const h=rows.length,w=rows[0].length,stride=Math.ceil(w*3/4)*4,b=Buffer.alloc(54+stride*h);
 b.write('BM');b.writeUInt32LE(b.length,2);b.writeUInt32LE(54,10);b.writeUInt32LE(40,14);b.writeInt32LE(w,18);b.writeInt32LE(topDown?-h:h,22);b.writeUInt16LE(1,26);b.writeUInt16LE(24,28);b.writeUInt32LE(stride*h,34);
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){const [r,g,bl]=rows[y][x],i=54+(topDown?y:h-1-y)*stride+x*3;b[i]=bl;b[i+1]=g;b[i+2]=r;}
 return {format:'bmp24',base64:b.toString('base64')};
}
function wav(rows,rate=8000){
 const frames=rows.length,channels=rows[0].length,b=Buffer.alloc(44+frames*channels*2);
 b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(channels,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*channels*2,28);b.writeUInt16LE(channels*2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(b.length-44,40);
 rows.forEach((row,f)=>row.forEach((v,ch)=>b.writeInt16LE(v,44+(f*channels+ch)*2)));
 return {format:'wav16',base64:b.toString('base64')};
}
const black=[0,0,0],white=[255,255,255],red=[255,0,0],green=[0,255,0];
const image=()=>bmp([[black,white],[red,green]]);
const audio=()=>wav([[100,-100],[0,0],[-100,100],[100,-100]]);
const make=(opts={})=>createMediaAnalysisSession({mode:'local-rehearsal',scope,...opts});
const approve=r=>({reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('spatial quadrants respect actual orientation and padded BMP rows',()=>{
 const a=analyzeMedia(image()).analysis,b=analyzeMedia(bmp([[black,white],[red,green]],true)).analysis;
 assert.deepEqual(a,b);assert.deepEqual(a.regions.map(r=>r.meanLuminance),[0,255,76,149]);
});
test('luminance and RGB histograms account for every pixel',()=>{
 const a=analyzeMedia(image()).analysis;
 assert.equal(a.luminanceHistogram.reduce((s,v)=>s+v,0),4);
 assert.equal(a.luminanceHistogram[0],1);assert.equal(a.luminanceHistogram[15],1);
 for(const h of Object.values(a.colorHistogram))assert.equal(h.reduce((s,v)=>s+v,0),4);
 assert.equal(a.colorHistogram.red[7],2);assert.equal(a.colorHistogram.blue[7],1);
});
test('contrast, directional edges and grayscale metrics are exact',()=>{
 const a=analyzeMedia(image()).analysis;
 assert.equal(a.contrast.range,255);assert.equal(a.contrast.mean,120);
 assert.deepEqual(a.edges,{threshold:32,horizontalPairs:2,verticalPairs:2,horizontalStrong:2,verticalStrong:2,meanAdjacentDifference:128});
 assert.equal(a.grayscalePixels,2);assert.equal(a.semanticUnderstanding,false);
});
test('single pixel has no invented edge or empty-region statistics',()=>{
 const a=analyzeMedia(bmp([[white]])).analysis;
 assert.deepEqual(a.regions.map(r=>r.meanLuminance),[255,null,null,null]);
 assert.equal(a.edges.meanAdjacentDifference,null);assert.equal(a.contrast.stdDev,0);
});
test('audio polarity, zero crossings, silence and DC offset',()=>{
 const a=analyzeMedia(audio()).analysis;
 assert.deepEqual(a.channels,[{positive:2,negative:1,zeroCrossings:2,nearSilent:1,dcOffset:25},{positive:1,negative:2,zeroCrossings:2,nearSilent:1,dcOffset:-25}]);
 assert.equal(a.stereoMeanAbsoluteDifference,150);assert.equal(a.speechRecognized,false);
});
test('audio windows cover all frames and never exceed sixteen',()=>{
 const a=analyzeMedia(wav(Array.from({length:33},()=>[40]))).analysis;
 assert.equal(a.windows.length,11);assert.equal(a.windows.reduce((s,w)=>s+w.frames,0),33);
 assert.ok(a.windows.every(w=>w.channels[0].rms===40&&w.channels[0].peak===40));assert.equal(a.stereoMeanAbsoluteDifference,null);
});
test('malformed and unsupported formats fail through existing strict validator',()=>{
 const x=image(),b=Buffer.from(x.base64,'base64');b.writeUInt16LE(32,28);
 assert.throws(()=>analyzeMedia({...x,base64:b.toString('base64')}),/UNSUPPORTED_BMP/);
 assert.throws(()=>analyzeMedia({format:'png',base64:x.base64}),/INVALID_MEDIA/);
 assert.throws(()=>analyzeMedia({...x,base64:x.base64+'='}),/INVALID_MEDIA/);
});
test('mixed-media review exposes digests only, exact approval, replay denial and detached input',()=>{
 const h=make(),inputs=[image(),audio()],original=structuredClone(inputs);
 const p=h.prepare(scope,{eventId:'mixed',inputs});assert.ok(!JSON.stringify(p).includes('base64'));
 inputs[0].base64='changed';assert.throws(()=>h.execute(scope,{...approve(p),confirmation:'APPROVE'}),/APPROVAL/);
 const done=h.execute(scope,approve(p));assert.equal(done.state,'completed');assert.equal(done.result.analyses.length,2);
 assert.equal(verifyMediaAnalysis({manifest:done.manifest,result:done.result,inputs:original,scope,expectedReviewHash:p.reviewHash}),true);
 assert.throws(()=>h.execute(scope,approve(p)),/INACTIVE/);h.close();
});
test('portable verification rejects changed media, scope, anchor and recomputed forged metrics',()=>{
 const h=make(),inputs=[image()],p=h.prepare(scope,{eventId:'proof',inputs}),done=h.execute(scope,approve(p));
 const args={manifest:done.manifest,result:done.result,inputs,scope,expectedReviewHash:p.reviewHash};
 const fake=structuredClone(done.result);fake.analyses[0].analysis.grayscalePixels=999;
 const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 for(const changed of [{result:fake},{inputs:[bmp([[white]])]},{scope:{actor:'other',tenant:'local'}},{expectedReviewHash:'0'.repeat(64)}])assert.equal(verifyMediaAnalysis({...args,...changed}),false);
 h.close();
});
test('locked, foreign scope, capacity, expiry and cancellation fail closed',()=>{
 let now=1000;const h=make({clock:()=>now});assert.throws(()=>createMediaAnalysisSession(),/LOCKED/);
 assert.throws(()=>h.prepare({actor:'other',tenant:'local'},{eventId:'x',inputs:[image()]}),/SCOPE/);
 const p=h.prepare(scope,{eventId:'x',inputs:[image()]});assert.throws(()=>h.prepare(scope,{eventId:'y',inputs:[image()]}),/CAPACITY/);
 now+=300000;assert.equal(h.inspect(scope).state,'expired');assert.throws(()=>h.execute(scope,approve(p)),/INACTIVE/);h.close();
 const other=make();const r=other.prepare(scope,{eventId:'cancel',inputs:[audio()]});assert.equal(other.cancel(scope).state,'cancelled');assert.throws(()=>other.execute(scope,approve(r)),/INACTIVE/);other.close();
});
