import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createMediaRequirementsSession,mediaRequirementCatalog,verifyMediaRequirements} from '../src/media-requirements.mjs';
const scope={actor:'owner',tenant:'local'};
const make=(opts={})=>createMediaRequirementsSession({mode:'local-rehearsal',scope,...opts});
function bmp(rows){
 const h=rows.length,w=rows[0].length,stride=Math.ceil(w*3/4)*4,b=Buffer.alloc(54+stride*h);
 b.write('BM');b.writeUInt32LE(b.length,2);b.writeUInt32LE(54,10);b.writeUInt32LE(40,14);b.writeInt32LE(w,18);b.writeInt32LE(-h,22);b.writeUInt16LE(1,26);b.writeUInt16LE(24,28);b.writeUInt32LE(stride*h,34);
 rows.forEach((row,y)=>row.forEach(([r,g,bl],x)=>{const i=54+y*stride+x*3;b[i]=bl;b[i+1]=g;b[i+2]=r;}));
 return {format:'bmp24',base64:b.toString('base64')};
}
function wav(rows){
 const frames=rows.length,channels=rows[0].length,b=Buffer.alloc(44+frames*channels*2);
 b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(channels,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(8000*channels*2,28);b.writeUInt16LE(channels*2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(b.length-44,40);
 rows.forEach((row,f)=>row.forEach((v,ch)=>b.writeInt16LE(v,44+(f*channels+ch)*2)));
 return {format:'wav16',base64:b.toString('base64')};
}
const black=[0,0,0],white=[255,255,255],red=[255,0,0],image=()=>bmp([[black,white],[red,white]]),audio=()=>wav([[100],[0],[-100],[100]]);
const rule=(id,sourceId,metric,operator,threshold,compareSourceId=null)=>({id,sourceId,metric,operator,threshold,compareSourceId});
const group=(id,mode,...checkIds)=>({id,mode,checkIds});
const request=()=>({eventId:'mixed',inputs:[image(),audio()],checks:[rule('visual','media-1','image.contrast_range','gte',200),rule('signal','media-2','audio.channel_1_rms','gte',80)],groups:[group('combined','all','visual','signal')]});
const approval=p=>({reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
function run(q){const h=make();try{return h.execute(scope,approval(h.prepare(scope,q)));}finally{h.close();}}
test('1: fixed typed catalog, detached metadata and unique units',()=>{
 const c=mediaRequirementCatalog();assert.equal(c.length,14);assert.equal(new Set(c.map(x=>x.id)).size,c.length);
 assert.equal(c.find(x=>x.id==='audio.sample_rate').unit,'hertz');c[0].id='forged';assert.equal(mediaRequirementCatalog()[0].id,'image.width');
});
test('2: actual mixed image and audio measurements satisfy explicit cross-modal group',()=>{
 const r=run(request());assert.equal(r.state,'completed');assert.equal(r.result.state,'pass');
 assert.deepEqual(r.result.checks.map(c=>[c.id,c.observed,c.state]),[['signal',87,'pass'],['visual',255,'pass']]);
 assert.deepEqual(r.result.counts,{pass:2,fail:0,unknown:0});assert.equal(r.result.semanticUnderstanding,false);
});
test('3: six integer operators, threshold boundaries and signed same-metric difference',()=>{
 const inputs=[bmp([[black]]),bmp([[white]])],checks=[
  rule('a','media-1','image.mean_luminance','eq',-255,'media-2'),
  rule('b','media-2','image.mean_luminance','ne',0),
  rule('c','media-1','image.mean_luminance','lt',1),
  rule('d','media-1','image.mean_luminance','lte',0),
  rule('e','media-2','image.mean_luminance','gt',254),
  rule('f','media-2','image.mean_luminance','gte',255)];
 const r=run({eventId:'compare',inputs,checks,groups:[group('all','all',...checks.map(c=>c.id))]});
 assert.equal(r.result.state,'pass');assert.equal(r.result.checks[0].observed,-255);
});
test('4: missing stereo channel and absent adjacent edges remain unknown',()=>{
 const checks=[rule('edge','media-1','image.edge_mean','eq',0),rule('stereo','media-2','audio.channel_2_rms','eq',0)];
 const r=run({eventId:'unknown',inputs:[bmp([[black]]),audio()],checks,groups:[group('any','any','edge','stereo')]});
 assert.equal(r.result.state,'unknown');assert.deepEqual(r.result.checks.map(c=>c.observed),[null,null]);assert.equal(r.result.counts.unknown,2);
});
test('5: all/any truth tables do not convert missing evidence into passing measurements',()=>{
 const checks=[rule('pass','media-1','image.contrast_range','eq',255),rule('fail','media-1','image.contrast_range','lt',255),rule('unknown','media-2','audio.stereo_difference','eq',0)];
 const groups=[group('anypass','any','pass','unknown'),group('anyunknown','any','fail','unknown'),group('anyfail','any','fail'),group('allfail','all','fail','unknown'),group('allunknown','all','pass','unknown')];
 const r=run({eventId:'logic',inputs:[image(),audio()],checks,groups});
 assert.deepEqual(Object.fromEntries(r.result.groups.map(g=>[g.id,g.state])),{allfail:'fail',allunknown:'unknown',anyfail:'fail',anypass:'pass',anyunknown:'unknown'});
 assert.equal(r.result.state,'fail');
});
test('6: ratio metrics use integer basis points and real denominators',()=>{
 const q={eventId:'ratios',inputs:[image(),audio()],checks:[rule('gray','media-1','image.grayscale_bps','eq',7500),rule('quiet','media-2','audio.channel_1_near_silent_bps','eq',2500)],groups:[group('all','all','gray','quiet')]};
 assert.equal(run(q).result.state,'pass');
});
test('7: invalid metrics, cross-unit comparison, bounds and ungrouped checks deny',()=>{
 for(const edit of [
 q=>q.checks[0].metric='__proto__',q=>q.checks[0].compareSourceId='media-2',
 q=>q.checks[0].threshold=256,q=>q.checks[0].threshold=1.5,q=>q.checks[0].sourceId='media-2',
 q=>q.checks.push(structuredClone(q.checks[0])),q=>q.groups[0].checkIds=['visual'],
 q=>q.groups[0].checkIds=['visual','missing'],q=>q.groups[0].mode='maybe',q=>q.inputs[0].base64='bad'
 ]){const h=make(),q=request();edit(q);assert.throws(()=>h.prepare(scope,q));h.close();}
});
test('8: canonical checks/groups, detached original inputs and exact one-use approval',()=>{
 const h=make({clock:()=>1000}),q=request(),other=make({clock:()=>1000}),p=h.prepare(scope,q);
 const reordered=structuredClone(q);reordered.checks.reverse();reordered.groups[0].checkIds.reverse();
 assert.equal(other.prepare(scope,reordered).reviewHash,p.reviewHash);
 assert.equal(JSON.stringify(p).includes('base64'),false);q.inputs[0].base64='changed';
 assert.throws(()=>h.execute(scope,{...approval(p),confirmation:'yes'}),/APPROVAL/);
 const done=h.execute(scope,approval(p));assert.equal(done.result.state,'pass');assert.throws(()=>h.execute(scope,approval(p)),/INACTIVE/);h.close();other.close();
});
test('9: externally anchored verification rejects rehashed forged metrics and changed media',()=>{
 const q=request(),r=run(q),args={manifest:r.manifest,result:r.result,inputs:q.inputs,scope,expectedReviewHash:r.reviewHash};
 assert.equal(verifyMediaRequirements(args),true);
 const fake=structuredClone(r.result);fake.checks[0].observed=0;const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 for(const change of [{result:fake},{inputs:[bmp([[black]]),audio()]},{scope:{actor:'other',tenant:'local'}},{expectedReviewHash:'0'.repeat(64)}])assert.equal(verifyMediaRequirements({...args,...change}),false);
});
test('10: default lock, foreign scope, expiry, cancellation and capacity',()=>{
 assert.throws(()=>createMediaRequirementsSession(),/LOCKED/);let now=1000;const h=make({clock:()=>now});
 assert.throws(()=>h.prepare({actor:'other',tenant:'local'},request()),/SCOPE/);
 const p=h.prepare(scope,request());assert.throws(()=>h.prepare(scope,request()),/CAPACITY/);
 now+=300000;assert.equal(h.inspect(scope).state,'expired');assert.throws(()=>h.execute(scope,approval(p)),/INACTIVE/);h.close();
 const b=make(),q=b.prepare(scope,request());assert.equal(b.cancel(scope).state,'cancelled');assert.throws(()=>b.execute(scope,approval(q)),/INACTIVE/);b.close();
});
