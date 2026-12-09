import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPrincipalAuthority} from '../src/principal.mjs';
import {openIntelligenceGovernanceRehearsal} from '../src/intelligence-governance-rehearsal.mjs';
import {openQuotaRehearsal} from '../src/quota-rehearsal.mjs';

const uuid=n=>'10000000-0000-0000-0000-'+String(n).padStart(12,'0');
const tenant=uuid(1),actor=uuid(2),other=uuid(3);
const binding={principalId:uuid(4),tenantId:tenant,actorId:actor,enabled:true};
const request=n=>({requestKey:uuid(n+100),maxCostMicroUsd:0});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-governance-')),path=join(dir,'quota.sqlite');
 let time=1800000000000;const clock=()=>time,stores=[],issuers=[];
 const keys={agent:Buffer.alloc(32,7),universe:Buffer.alloc(32,8)};
 function open(product='agent',scenario='success',bindings=[binding]){
  const s=openIntelligenceGovernanceRehearsal({mode:'offline-rehearsal',path,product,key:keys[product],clock,bindings,scenario});stores.push(s);return s;
 }
 function token(product='agent',changes={}){
  const issuer=createPrincipalAuthority({key:keys[product],clock});issuers.push(issuer);
  return issuer.issue({sub:actor,tenant,role:'operator',ttlMs:60000,...changes}).token;
 }
 function ledger(){const s=openQuotaRehearsal(path,{mode:'offline-rehearsal',clock});stores.push(s);return s}
 t.after(()=>{for(const s of stores)s.close();for(const i of issuers)i.close();rmSync(dir,{recursive:true,force:true})});
 return {path,clock,open,token,ledger,advance:n=>time+=n};
}

test('verified identity reserves before fixed synthetic settlement; cost provenance stays explicit',t=>{
 const f=fixture(t),s=f.open(),token=f.token(),input=request(1);
 const r=s.run(token,input);
 assert.equal(r.status,'synthetic-complete');
 assert.equal(r.reservation.state,'reserved');
 assert.equal(r.reservation.costMicroUsd,null);
 assert.equal(r.receipt.state,'settled');
 assert.equal(r.receipt.costMicroUsd,0);
 assert.equal(r.usage.source,'synthetic');
 assert.equal(r.text,'Hello fixture');
 assert.equal(r.objectiveVerified,false);
 assert.equal(r.externalDispatch,false);
 assert.equal(r.retryAllowed,false);
 assert.ok(!JSON.stringify(r).includes(token));
 assert.deepEqual(s.inspect(token,input),r.receipt);
});
test('tampered and foreign-product tokens fail before quota consumption',t=>{
 const f=fixture(t),s=f.open(),token=f.token();
 const parts=token.split('.');parts[2]=(parts[2][0]==='A'?'B':'A')+parts[2].slice(1);
 for(const bad of [parts.join('.'),f.token('universe'),'Bearer '+token])assert.throws(()=>s.run(bad,request(1)),/QUOTA_IDENTITY_DENIED/);
 assert.equal(f.ledger().status().day,0);
});
test('client cannot inject identity, a live provider, a response or a budget',t=>{
 const f=fixture(t),s=f.open(),token=f.token();
 for(const extra of [{tenantId:other},{product:'universe'},{envelope:{}},{scenario:'success'},{model:'other'},{maxCostMicroUsd:1}])assert.throws(()=>s.run(token,{...request(1),...extra}),/QUOTA_IDENTITY_DENIED/);
 assert.equal(f.ledger().status().day,0);
});
test('disabled, unbound and read-only local identities cannot consume quota',t=>{
 const f=fixture(t),s=f.open(),disabled=f.open('agent','success',[{...binding,enabled:false}]);
 assert.throws(()=>disabled.run(f.token(),request(1)),/QUOTA_IDENTITY_DENIED/);
 assert.throws(()=>s.run(f.token('agent',{sub:other}),request(1)),/QUOTA_IDENTITY_DENIED/);
 assert.throws(()=>s.run(f.token('agent',{role:'observer'}),request(1)),/QUOTA_IDENTITY_DENIED/);
 assert.equal(f.ledger().status().day,0);
});
test('receipt inspection is actor and product scoped',t=>{
 const f=fixture(t),a=f.open('agent','success',[binding,{principalId:uuid(5),tenantId:tenant,actorId:other,enabled:true}]),u=f.open('universe');
 const input=request(1);a.run(f.token(),input);
 assert.equal(a.inspect(f.token('agent',{sub:other}),input),null);
 assert.equal(u.inspect(f.token('universe'),input),null);
 assert.equal(a.inspect(f.token(),input).state,'settled');
});
test('replay is rejected after process reopen and across products sharing a file',t=>{
 const f=fixture(t),a=f.open();a.run(f.token(),request(1));a.close();
 const b=f.open(),u=f.open('universe');
 assert.throws(()=>b.run(f.token(),request(1)),/QUOTA_DUPLICATE_REQUEST/);
 assert.throws(()=>u.run(f.token('universe'),request(1)),/QUOTA_DUPLICATE_REQUEST/);
 assert.equal(f.ledger().status().day,1);
});
test('rolling admission quota is shared across both configured product wrappers',t=>{
 const f=fixture(t),a=f.open(),u=f.open('universe');
 for(let i=0;i<10;i++){const product=i%2?'agent':'universe';(i%2?a:u).run(f.token(product),request(i));}
 assert.throws(()=>a.run(f.token(),request(11)),/QUOTA_MINUTE_LIMIT/);
 f.advance(60000);
 assert.equal(u.run(f.token('universe'),request(11)).receipt.state,'settled');
 assert.equal(f.ledger().status().day,11);
});
test('synthetic provider failure holds all new admissions across product and reopen',t=>{
 const f=fixture(t),a=f.open('agent','rate-limit');
 const r=a.run(f.token(),request(1));
 assert.equal(r.status,'uncertain');assert.equal(r.receipt.costMicroUsd,null);
 assert.equal(r.usage.source,'unknown');assert.equal(r.text,null);
 a.close();f.advance(86400001);
 const u=f.open('universe');
 assert.throws(()=>u.run(f.token('universe'),request(2)),/QUOTA_RECONCILIATION_REQUIRED/);
 assert.equal(f.ledger().status().uncertain,1);
 assert.equal(typeof u.reconcileSynthetic,'undefined');
});
test('expiry is enforced on both new work and receipt reads',t=>{
 const f=fixture(t),s=f.open(),token=f.token();s.run(token,request(1));f.advance(60000);
 assert.throws(()=>s.inspect(token,request(1)),/QUOTA_IDENTITY_DENIED/);
 assert.throws(()=>s.run(token,request(2)),/QUOTA_IDENTITY_DENIED/);
 assert.equal(f.ledger().status().day,1);
});
test('closed adapter cannot run or read; live or injected configuration is rejected',t=>{
 const f=fixture(t),s=f.open(),token=f.token();s.close();s.close();
 assert.throws(()=>s.run(token,request(1)),/INTELLIGENCE_REHEARSAL_CLOSED/);
 assert.throws(()=>s.inspect(token,request(1)),/INTELLIGENCE_REHEARSAL_CLOSED/);
 const config={mode:'offline-rehearsal',path:f.path,product:'agent',key:Buffer.alloc(32,7),clock:f.clock,bindings:[binding],scenario:'success'};
 assert.throws(()=>openIntelligenceGovernanceRehearsal({...config,mode:'live'}),/INTELLIGENCE_REHEARSAL_CONFIG_DENIED/);
 assert.throws(()=>openIntelligenceGovernanceRehearsal({...config,fetch:()=>{}}),/INTELLIGENCE_REHEARSAL_CONFIG_DENIED/);
});
