import test from 'node:test';import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {createUniverseBridge,encodeUniverseStatus,universeCatalog} from '../src/universe-bridge.mjs';
const keys=generateKeyPairSync('ed25519'),other=generateKeyPairSync('ed25519');
const snapshot={contract:'eternyx-universe-status-v1',issuer:'eternyx-universe',audience:'eternyx-agent',owner:'synthetic-owner',tenant:'synthetic-tenant',nonce:'a'.repeat(32),issuedAt:1000,expiresAt:2000,sourceRevision:'a'.repeat(40),capabilities:[{id:'workspace',status:'available'},{id:'octad-sandbox',status:'locked'}]};
const make=opts=>createUniverseBridge({mode:'offline-rehearsal',owner:snapshot.owner,tenant:snapshot.tenant,publicKey:keys.publicKey,clock:()=>1500,...opts});
const envelope=(s=snapshot,key=keys.privateKey)=>({snapshot:s,signature:sign(null,Buffer.from(encodeUniverseStatus(s)),key).toString('base64url')});
test('default lock, trusted key type and fixed execution denial',()=>{
 assert.throws(()=>createUniverseBridge(),/LOCKED/);assert.throws(()=>make({publicKey:generateKeyPairSync('ec',{namedCurve:'prime256v1'}).publicKey}),/INVALID_TRUST_KEY/);
 const b=make();assert.throws(()=>b.execute(),/EXECUTION_LOCKED/);
});
test('exact nine pillars and eight Octad IDs, no ninth Octad capability or mutable catalog',()=>{
 const c=universeCatalog();assert.equal(c.filter(x=>x.group==='pillar').length,9);assert.equal(c.filter(x=>x.group==='octad').length,8);
 assert.equal(new Set(c.map(x=>x.id)).size,17);assert.ok(c.filter(x=>x.group==='octad').every(x=>x.referenceRoute===null));c[0].id='changed';assert.equal(universeCatalog()[0].id,'developer-studio');
});
test('signed scoped status accepted; unreported capabilities unknown and all execution locked',()=>{
 const r=make().accept(envelope());assert.equal(r.signatureVerified,true);assert.equal(r.sourceClaimsOnly,true);assert.equal(r.networkUsed,false);assert.equal(r.externalActions,false);
 assert.equal(r.capabilities.find(x=>x.id==='workspace').reportedStatus,'available');assert.equal(r.capabilities.find(x=>x.id==='octad-sandbox').reportedStatus,'locked');
 assert.equal(r.capabilities.filter(x=>!x.reported&&x.reportedStatus==='unknown').length,15);assert.ok(r.capabilities.every(x=>x.execution==='locked'));
});
test('canonical ordering binds semantic snapshot, tampering and wrong signer rejected',()=>{
 const b=make(),e=envelope();const reverse={...snapshot,capabilities:[...snapshot.capabilities].reverse()};assert.equal(encodeUniverseStatus(reverse),encodeUniverseStatus(snapshot));
 assert.throws(()=>b.accept({...e,snapshot:{...snapshot,capabilities:[{id:'workspace',status:'degraded'}]}}),/SIGNATURE_DENIED/);
 assert.throws(()=>b.accept(envelope(snapshot,other.privateKey)),/SIGNATURE_DENIED/);
 assert.equal(b.accept({...e,snapshot:reverse}).signatureVerified,true);
});
test('cross-owner and tenant, audience and issuer denied',()=>{
 const b=make();for(const s of [{...snapshot,owner:'other'},{...snapshot,tenant:'other'}])assert.throws(()=>b.accept(envelope(s)),/SCOPE_DENIED/);
 for(const s of [{...snapshot,audience:'other'},{...snapshot,issuer:'other'}])assert.throws(()=>encodeUniverseStatus(s),/INVALID_UNIVERSE_STATUS/);
});
test('unknown capabilities, duplicate IDs, arbitrary fields and invalid time bounds denied',()=>{
 for(const s of [{...snapshot,token:'secret'},{...snapshot,capabilities:[{id:'octad-ninth',status:'available'}]},{...snapshot,capabilities:[snapshot.capabilities[0],snapshot.capabilities[0]]},{...snapshot,capabilities:[{id:'workspace',status:'available',url:'https://example.test'}]},{...snapshot,expiresAt:301001},{...snapshot,capabilities:Array(1)}])assert.throws(()=>encodeUniverseStatus(s),/INVALID_/);
});
test('expiry, future issuance, replay and out-of-order status denied',()=>{
 let time=1500;const b=make({clock:()=>time});b.accept(envelope());assert.throws(()=>b.accept(envelope()),/REPLAY_DENIED/);
 assert.throws(()=>b.accept(envelope({...snapshot,nonce:'b'.repeat(32),issuedAt:999})),/OUT_OF_ORDER/);
 assert.throws(()=>b.accept(envelope({...snapshot,nonce:'c'.repeat(32),issuedAt:1501})),/EXPIRED/);
 time=2000;assert.throws(()=>b.accept(envelope()),/EXPIRED/);
});
test('bounded replay cache fails closed until expired entries can be pruned',()=>{
 let time=1500;const b=make({clock:()=>time,maxReplay:1});b.accept(envelope());
 const newer={...snapshot,nonce:'b'.repeat(32),issuedAt:1500,expiresAt:2500};assert.throws(()=>b.accept(envelope(newer)),/REPLAY_CAPACITY/);
 time=2000;assert.equal(b.accept(envelope(newer)).signatureVerified,true);
});
test('malformed signature and envelope extras rejected',()=>{
 const b=make(),e=envelope();for(const x of [{...e,publicKey:'untrusted'},{...e,signature:'bad'},{...e,signature:'A'.repeat(86)}])assert.throws(()=>b.accept(x),/INVALID_ENVELOPE|SIGNATURE_DENIED/);
});

test('clock rollback cannot resurrect a pruned nonce; private keys rejected',()=>{
 assert.throws(()=>make({publicKey:keys.privateKey}),/INVALID_TRUST_KEY/);
 assert.throws(()=>make({publicKey:keys.privateKey.export({type:'pkcs8',format:'pem'})}),/INVALID_TRUST_KEY/);
 let time=1500;const b=make({clock:()=>time,maxReplay:1});b.accept(envelope());
 time=2000;b.accept(envelope({...snapshot,nonce:'b'.repeat(32),expiresAt:2500}));
 time=1500;assert.throws(()=>b.accept(envelope()),/INVALID_CLOCK/);
});
