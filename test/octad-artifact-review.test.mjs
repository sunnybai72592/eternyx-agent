import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto,createHash} from 'node:crypto';
import {octadArtifactDigest,octadEngines,createOctadArtifactReview} from '../src/octad-artifact-review.mjs';
const scope={actor:'owner',tenant:'local'};
const artifact=(id,engine='nexus',parentIds=[],payload={private:'inert content'})=>({version:1,id,engine,kind:'snapshot',createdAt:'2026-12-02T00:00:00.000Z',parentIds,payload});
const raw=a=>JSON.stringify(a);
const pins=rs=>rs.map(r=>({id:JSON.parse(r).id,digest:octadArtifactDigest(r)}));
const open=(rs,opts={})=>createOctadArtifactReview({mode:'offline-review',scope,expected:pins(rs),...opts});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('matches pinned upstream Octad v1 digest encoding using independent WebCrypto implementation',async()=>{
 const a=artifact('a','nexus',[],{b:2,a:1});
 const canonical=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
 const bytes=new TextEncoder().encode('eternyx-artifact-v1\\n'+canonical(a));
 const expected=Buffer.from(await webcrypto.subtle.digest('SHA-256',bytes)).toString('hex');
 assert.equal(octadArtifactDigest(raw(a)),expected);
 assert.equal(octadArtifactDigest(raw({...a,payload:{a:1,b:2}})),expected);
 assert.notEqual(octadArtifactDigest(raw({...a,payload:{a:2,b:2}})),expected);
});
test('all eight engine identities, deterministic lineage and no payload disclosure',()=>{
 const rs=octadEngines.map((e,i)=>raw(artifact('a'+i,e,i?['a'+(i-1)]:[])));
 const r=open(rs),p=r.prepare([...rs].reverse());assert.equal(p.result,null);
 const done=r.execute(approve(p)),out=done.result.report;
 assert.equal(done.state,'completed');assert.equal(out.maxDepth,7);assert.deepEqual(out.roots,['a0']);assert.deepEqual(out.leaves,['a7']);
 assert.deepEqual(out.artifacts.map(x=>x.engine),octadEngines);assert.ok(out.engines.every(e=>e.count===1));
 assert.ok(!JSON.stringify(done).includes('inert content'));assert.equal(out.externalActions,false);
 assert.equal(r.verifyReceipt(done.result,rs),true);
 assert.equal(r.verifyReceipt(done.result,[...rs].reverse()),true);
});
test('branching and merging lineage is topologically ordered with stable independent roots',()=>{
 const rs=[raw(artifact('root-b')),raw(artifact('root-a')),raw(artifact('merge','axiom',['root-b','root-a']))];
 const r=open(rs),done=r.execute(approve(r.prepare(rs)));
 assert.equal(done.result.report.maxDepth,1);
 assert.deepEqual(new Set(done.result.report.roots),new Set(['root-a','root-b']));
 assert.equal(done.result.report.artifacts.at(-1).id,'merge');
});
test('pins reject tampered, duplicate, missing, extra and substituted artifacts',()=>{
 const rs=[raw(artifact('a')),raw(artifact('b','cosmos',['a']))];
 for(const input of [[raw(artifact('a','nexus',[],{altered:true})),rs[1]],[rs[0],rs[0]],[rs[0]],[...rs,raw(artifact('c'))],[rs[0],raw(artifact('c'))]]){
  assert.throws(()=>open(rs).prepare(input),/OCTAD_/);
 }
});
test('missing parent, cycles and self parent fail closed',()=>{
 for(const rs of [[raw(artifact('a','nexus',['missing']))],[raw(artifact('a','nexus',['b'])),raw(artifact('b','axiom',['a']))]]){
  assert.throws(()=>open(rs).prepare(rs),/OCTAD_(MISSING_PARENT|LINEAGE_CYCLE)/);
 }
 assert.throws(()=>octadArtifactDigest(raw(artifact('a','nexus',['a']))),/INVALID_ARTIFACT/);
});
test('default lock, exact one-use approval, expiry and cancellation',()=>{
 const rs=[raw(artifact('a'))];assert.throws(()=>createOctadArtifactReview({scope,expected:pins(rs)}),/LOCKED/);
 let t=1000;const r=open(rs,{clock:()=>t}),p=r.prepare(rs);
 assert.throws(()=>r.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 assert.throws(()=>r.prepare(rs),/ALREADY_USED/);
 t+=300000;assert.throws(()=>r.execute(approve(p)),/INACTIVE/);assert.equal(r.inspect().state,'expired');
 const next=open(rs),q=next.prepare(rs);next.cancel();assert.throws(()=>next.execute(approve(q)),/INACTIVE/);
 const other=open(rs),s=other.prepare(rs);other.execute(approve(s));assert.throws(()=>other.execute(approve(s)),/INACTIVE/);
});
test('unsafe keys, invalid numbers, engine aliases, complexity and large payload denied',()=>{
 const a=artifact('a');
 for(const r of [raw({...a,engine:'ninth'}),raw({...a,extra:true}),raw({...a,payload:'x'.repeat(262144)}),raw({...a,payload:JSON.parse('{"__proto__":{"x":1}}')}),raw({...a,payload:0}).replace('"payload":0','"payload":1e400'),raw({...a,payload:0}).replace('"payload":0','"payload":-0'),raw({...a,payload:Array.from({length:20001},()=>0)})]){
  assert.throws(()=>octadArtifactDigest(r),/OCTAD_/);
 }
});
test('receipt recomputation rejects fabricated report and changed source despite recomputed digest',()=>{
 const rs=[raw(artifact('a'))],r=open(rs),done=r.execute(approve(r.prepare(rs)));
 const fake=structuredClone(done.result);fake.report.maxDepth=99;
 const {resultHash,...body}=fake;
 const canonical=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
 fake.resultHash=createHash('sha256').update(canonical(body)).digest('hex');
 assert.equal(r.verifyReceipt(fake,rs),false);assert.equal(r.verifyReceipt(done.result,[raw(artifact('a','nexus',[],false))]),false);
});
