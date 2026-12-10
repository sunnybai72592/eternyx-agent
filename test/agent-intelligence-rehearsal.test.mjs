import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPrincipalAuthority} from '../src/principal.mjs';
import {openAgentIntelligenceRehearsal} from '../src/agent-intelligence-rehearsal.mjs';
import {openIntelligenceGovernanceRehearsal} from '../src/intelligence-governance-rehearsal.mjs';
import {openQuotaRehearsal} from '../src/quota-rehearsal.mjs';

const uuid=n=>'10000000-0000-0000-0000-'+String(n).padStart(12,'0');
const tenant=uuid(1),actor=uuid(2),other=uuid(3);
const binding={principalId:uuid(4),tenantId:tenant,actorId:actor,enabled:true};
const input=n=>({runKey:uuid(n+100),maxCostMicroUsd:0});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-agent-v2-')),path=join(dir,'quota.sqlite');
 let now=1800000000000;const clock=()=>now,stores=[],issuers=[];
 const keys={agent:Buffer.alloc(32,7),universe:Buffer.alloc(32,8)};
 const config=(product='agent',scenario='success',bindings=[binding])=>({mode:'offline-rehearsal',path,product,key:keys[product],clock,bindings,scenario});
 function open(...args){const s=openAgentIntelligenceRehearsal(config(...args));stores.push(s);return s}
 function token(product='agent',changes={}){
  const issuer=createPrincipalAuthority({key:keys[product],clock});issuers.push(issuer);
  return issuer.issue({sub:actor,tenant,role:'operator',ttlMs:60000,...changes}).token;
 }
 function ledger(){const s=openQuotaRehearsal(path,{mode:'offline-rehearsal',clock});stores.push(s);return s}
 function seed(count){
  const s=openIntelligenceGovernanceRehearsal(config());stores.push(s);
  for(let i=0;i<count;i++)s.run(token(),{requestKey:uuid(1000+i),maxCostMicroUsd:0});
 }
 t.after(()=>{for(const s of stores)s.close();for(const i of issuers)i.close();rmSync(dir,{recursive:true,force:true})});
 return {config,open,token,ledger,seed,advance:n=>now+=n};
}
test('three model turns consume three distinct reservations including final answer',async t=>{
 const f=fixture(t),s=f.open(),r=await s.run(f.token(),input(1));
 assert.equal(r.result.status,'completed');
 assert.equal(r.simulatedAttempts,3);
 assert.equal(new Set(r.accounting.map(a=>a.requestKey)).size,3);
 for(const a of r.accounting){
  assert.equal(a.reservation.state,'reserved');
  assert.equal(a.reservation.costMicroUsd,null);
  assert.equal(a.receipt.state,'settled');
  assert.equal(a.receipt.costMicroUsd,0);
  assert.equal(a.usage.source,'synthetic');
 }
 assert.equal(r.simulatedCostMicroUsd,0);
 assert.equal(f.ledger().status().day,3);
 assert.equal(r.externalDispatch,false);
 // The fixture objective is verified against its reviewed criteria from the
 // recorded receipts, so this is now a real verdict rather than a flat flag.
 assert.equal(r.objectiveVerified,true);
 assert.equal(r.result.verification.state,'verified');
});
test('real local tool execution feeds the next dependent scripted model turn',async t=>{
 const f=fixture(t),r=await f.open().run(f.token(),input(1));
 assert.deepEqual(r.result.receipts.map(x=>x.output.sum),[10,14]);
 assert.deepEqual(r.result.turns[1].proposed[0].arguments.values,[10,4]);
 assert.equal(r.result.final,'Synthetic verified tool result: 14');
 assert.equal(r.result.objectiveVerified,true);
 assert.equal(r.result.verification.met,1);
 assert.match(r.runDigest,/^[a-f0-9]{64}$/);
});
test('same run key cannot replay after reopening or across products sharing ledger',async t=>{
 const f=fixture(t),s=f.open(),req=input(1);
 await s.run(f.token(),req);s.close();
 const a=await f.open().run(f.token(),req),b=await f.open('universe').run(f.token('universe'),req);
 for(const r of [a,b]){
  assert.equal(r.result.reason,'QUOTA_DUPLICATE_REQUEST');
  assert.equal(r.result.receipts.length,0);assert.equal(r.simulatedAttempts,0);
 }
 assert.equal(f.ledger().status().day,3);
});
test('minute exhaustion stops before the next tool and preserves earlier evidence',async t=>{
 const f=fixture(t);f.seed(9);
 const r=await f.open().run(f.token(),input(1));
 assert.equal(r.result.status,'failed');assert.equal(r.result.reason,'QUOTA_MINUTE_LIMIT');
 assert.equal(r.simulatedAttempts,1);assert.equal(r.result.receipts.length,1);
 assert.equal(r.result.receipts[0].output.sum,10);assert.equal(r.result.final,null);
 assert.equal(r.simulatedCostMicroUsd,null);assert.equal(f.ledger().status().day,10);
});
test('uncertain first model turn executes no tools and blocks both products',async t=>{
 const f=fixture(t),r=await f.open('agent','rate-limit').run(f.token(),input(1));
 assert.equal(r.result.reason,'AGENT_INTELLIGENCE_UNCERTAIN');
 assert.equal(r.result.receipts.length,0);assert.equal(r.simulatedAttempts,1);
 assert.equal(r.accounting[0].receipt.costMicroUsd,null);assert.equal(r.simulatedCostMicroUsd,null);
 f.advance(60000);
 const b=await f.open('universe').run(f.token('universe'),input(2));
 assert.equal(b.result.reason,'QUOTA_RECONCILIATION_REQUIRED');
 assert.equal(b.simulatedAttempts,0);assert.equal(f.ledger().status().uncertain,1);
});
test('bad local credentials and client-injected parameters consume no quota',async t=>{
 const f=fixture(t),s=f.open();
 for(const token of [f.token('universe'),f.token('agent',{sub:other}),f.token('agent',{role:'observer'}),'bad']){
  const r=await s.run(token,input(1));assert.equal(r.result.reason,'QUOTA_IDENTITY_DENIED');assert.equal(r.simulatedAttempts,0);
 }
 for(const extra of [{objective:'arbitrary'},{transport:{}},{model:'cloud'},{maxCostMicroUsd:1},{runKey:'invalid'}])
  await assert.rejects(s.run(f.token(),{...input(1),...extra}),/AGENT_INTELLIGENCE_INPUT_DENIED/);
 assert.equal(f.ledger().status().day,0);
});
test('turn inspection is durable and actor/product scoped',async t=>{
 const f=fixture(t),s=f.open('agent','success',[binding,{principalId:uuid(5),tenantId:tenant,actorId:other,enabled:true}]),req=input(1);
 const r=await s.run(f.token(),req);s.close();
 const reopened=f.open('agent','success',[binding,{principalId:uuid(5),tenantId:tenant,actorId:other,enabled:true}]);
 for(let step=1;step<=3;step++)assert.deepEqual(reopened.inspectTurn(f.token(),{...req,step}),r.accounting[step-1].receipt);
 assert.equal(reopened.inspectTurn(f.token('agent',{sub:other}),{...req,step:1}),null);
 assert.equal(f.open('universe').inspectTurn(f.token('universe'),{...req,step:1}),null);
 assert.throws(()=>reopened.inspectTurn(f.token(),{...req,step:4}),/AGENT_INTELLIGENCE_INPUT_DENIED/);
});
test('expired credential blocks run and receipt inspection',async t=>{
 const f=fixture(t),s=f.open(),token=f.token();await s.run(token,input(1));f.advance(60000);
 assert.throws(()=>s.inspectTurn(token,{...input(1),step:1}),/QUOTA_IDENTITY_DENIED/);
 assert.equal((await s.run(token,input(2))).result.reason,'QUOTA_IDENTITY_DENIED');
 assert.equal(f.ledger().status().day,3);
});
test('concurrent run on one wrapper and close during run fail closed',async t=>{
 const f=fixture(t),s=f.open(),token=f.token();
 const first=s.run(token,input(1));
 await assert.rejects(s.run(token,input(2)),/AGENT_INTELLIGENCE_BUSY/);
 assert.throws(()=>s.close(),/AGENT_INTELLIGENCE_BUSY/);
 assert.equal((await first).result.status,'completed');
 assert.equal(f.ledger().status().day,3);
});
test('explicit offline configuration and closed wrapper cannot be bypassed',async t=>{
 const f=fixture(t),s=f.open();s.close();s.close();
 await assert.rejects(s.run(f.token(),input(1)),/AGENT_INTELLIGENCE_CLOSED/);
 assert.throws(()=>s.inspectTurn(f.token(),{...input(1),step:1}),/AGENT_INTELLIGENCE_CLOSED/);
 assert.throws(()=>openAgentIntelligenceRehearsal({...f.config(),mode:'live'}),/AGENT_INTELLIGENCE_CONFIG_DENIED/);
 assert.throws(()=>openAgentIntelligenceRehearsal({...f.config(),transport:{}}),/AGENT_INTELLIGENCE_CONFIG_DENIED/);
});
