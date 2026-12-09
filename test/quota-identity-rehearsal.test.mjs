import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrincipalAuthority} from '../src/principal.mjs';
import {createOfflineQuotaIdentity} from '../src/quota-identity-rehearsal.mjs';

const tenant='10000000-0000-0000-0000-000000000001';
const actor='20000000-0000-0000-0000-000000000001';
const principal='30000000-0000-0000-0000-000000000001';
const request='40000000-0000-0000-0000-000000000001';
const other='20000000-0000-0000-0000-000000000002';
const valid={requestKey:request,maxCostMicroUsd:0};
const reject=fn=>assert.throws(fn,/^Error: QUOTA_IDENTITY_DENIED$/);
function fixture(overrides={}){
 let now=1800000000000;
 const clock=()=>now,key=Buffer.alloc(32,7),binding={principalId:principal,tenantId:tenant,actorId:actor,enabled:true};
 const issuer=createPrincipalAuthority({key,clock});
 const config={mode:'offline-rehearsal',product:'agent',key,clock,bindings:[binding],...overrides};
 const adapter=createOfflineQuotaIdentity(config);
 const issue=(changes={})=>issuer.issue({sub:actor,tenant,role:'operator',ttlMs:60000,...changes}).token;
 return {adapter,issue,key,binding,config,advance:n=>now+=n};
}
test('signed local principal projects exact private assessment arguments without authority to execute',()=>{
 const {adapter,issue}=fixture();
 const token=issue(),out=adapter.project(token,valid);
 assert.deepEqual(out,{schema:'eternyx-quota-identity-rehearsal-v1',mode:'offline-rehearsal',product:'agent',tenantId:tenant,actorId:actor,assessmentArgs:{p_principal:principal,p_key:request,p_budget:0},allowed:false,externalDispatch:false,automaticFallback:false,costMicroUsd:null});
 assert.ok(Object.isFrozen(out)&&Object.isFrozen(out.assessmentArgs));
 assert.ok(!JSON.stringify(out).includes(token));
});
test('request body cannot inject product tenant actor principal or dispatch',()=>{
 const {adapter,issue}=fixture(),token=issue();
 for(const extra of [{product:'universe'},{tenantId:other},{actorId:other},{principalId:other},{externalDispatch:true},{p_budget:0}])reject(()=>adapter.project(token,{...valid,...extra}));
});
test('positive, unknown and malformed budget or request ids are denied',()=>{
 const {adapter,issue}=fixture(),token=issue();
 for(const x of [1,-1,null,'0',NaN])reject(()=>adapter.project(token,{...valid,maxCostMicroUsd:x}));
 for(const x of [null,'not-uuid','00000000-0000-0000-0000-000000000000'])reject(()=>adapter.project(token,{...valid,requestKey:x}));
});
test('signed but unbound actors and tenants are denied',()=>{
 const {adapter,issue}=fixture();
 reject(()=>adapter.project(issue({sub:other}),valid));
 reject(()=>adapter.project(issue({tenant:other}),valid));
});
test('disabled principal and read-only roles cannot project',()=>{
 const disabled=fixture({bindings:[{principalId:principal,tenantId:tenant,actorId:actor,enabled:false}]});
 reject(()=>disabled.adapter.project(disabled.issue(),valid));
 const {adapter,issue}=fixture();
 for(const role of ['observer','assistant'])reject(()=>adapter.project(issue({role}),valid));
});
test('tampered, foreign-key and noncanonical tokens are denied',()=>{
 const {adapter,issue}=fixture(),token=issue(),parts=token.split('.');
 const forged=Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(parts[1],'base64url')),sub:other})).toString('base64url');
 reject(()=>adapter.project('v1.'+forged+'.'+parts[2],valid));
 reject(()=>adapter.project(token+'=',valid));
 reject(()=>adapter.project('Bearer '+token,valid));
 const otherIssuer=createPrincipalAuthority({key:Buffer.alloc(32,8),clock:()=>1800000000000});
 reject(()=>adapter.project(otherIssuer.issue({sub:actor,tenant,role:'operator',ttlMs:60000}).token,valid));
});
test('expired and overly long lived local credentials are denied',()=>{
 const {adapter,issue,advance}=fixture();
 reject(()=>adapter.project(issue({ttlMs:300001}),valid));
 const token=issue();advance(60000);
 reject(()=>adapter.project(token,valid));
});
test('product-specific keys and trusted configuration fix product boundary',()=>{
 const a=fixture(),u=fixture({product:'universe',key:Buffer.alloc(32,9)});
 reject(()=>u.adapter.project(a.issue(),valid));
 const issuer=createPrincipalAuthority({key:Buffer.alloc(32,9),clock:()=>1800000000000});
 const token=issuer.issue({sub:actor,tenant,role:'operator',ttlMs:60000}).token;
 assert.equal(u.adapter.project(token,valid).product,'universe');
});
test('ambiguous registry and unknown configuration are rejected',()=>{
 const {config,binding}=fixture();
 reject(()=>createOfflineQuotaIdentity({...config,bindings:[binding,{...binding,principalId:other}]}));
 reject(()=>createOfflineQuotaIdentity({...config,bindings:[binding,{...binding,actorId:other}]}));
 reject(()=>createOfflineQuotaIdentity({...config,mode:'live'}));
 reject(()=>createOfflineQuotaIdentity({...config,dispatch:()=>{throw Error('unreachable')}}));
});
test('config copies, repeat proposals and closure never create execution rights',()=>{
 const {adapter,issue,key,binding,config}=fixture(),token=issue();
 key.fill(1);binding.enabled=false;config.bindings.length=0;config.product='universe';
 const first=adapter.project(token,valid);
 assert.equal(first.product,'agent');
 assert.deepEqual(adapter.project(token,valid),first);
 assert.equal(first.allowed,false);
 assert.equal(first.costMicroUsd,null);
 adapter.close();adapter.close();
 reject(()=>adapter.project(token,valid));
});
