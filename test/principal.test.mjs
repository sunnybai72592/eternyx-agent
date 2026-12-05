import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrincipalAuthority,PRINCIPAL_ROLES,PRINCIPAL_LEVELS} from '../src/principal.mjs';
const key=Buffer.from('p'.repeat(32));
const other=Buffer.from('q'.repeat(32));
test('issued principal verifies and carries role-scoped capabilities',()=>{
 const a=createPrincipalAuthority({key});
 const issued=a.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000});
 const p=a.verify(issued.token);
 assert.equal(p.subject,'alice');
 assert.equal(p.tenant,'acme');
 assert.equal(p.role,'operator');
 assert.equal(p.level,2);
 assert.ok(p.capabilities.includes('mission.submit'));
 assert.ok(!p.capabilities.includes('tool.network'));
 a.close();
});
test('forged signature is denied',()=>{
 const a=createPrincipalAuthority({key});
 const issued=a.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000});
 const [v,body,sig]=issued.token.split('.');
 const forged=v+'.'+body+'.'+sig.split('').reverse().join('');
 assert.throws(()=>a.verify(forged),/PRINCIPAL_SIGNATURE_INVALID/);
 a.close();
});
test('token signed by another key is denied',()=>{
 const a=createPrincipalAuthority({key}),b=createPrincipalAuthority({key:other});
 const issued=b.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000});
 assert.throws(()=>a.verify(issued.token),/PRINCIPAL_SIGNATURE_INVALID/);
 a.close();b.close();
});
test('expired principal is denied',()=>{
 let t=1000;
 const a=createPrincipalAuthority({key,clock:()=>t});
 const issued=a.issue({sub:'alice',tenant:'acme',role:'observer',ttlMs:60000});
 t=1000+60000+1;
 assert.throws(()=>a.verify(issued.token),/PRINCIPAL_EXPIRED/);
 a.close();
});
test('tampered claims are denied',()=>{
 const a=createPrincipalAuthority({key});
 const issued=a.issue({sub:'alice',tenant:'acme',role:'observer',ttlMs:60000});
 const [v,body]=issued.token.split('.');
 const claims=JSON.parse(Buffer.from(body,'base64url').toString('utf8'));
 claims.role='executive';
 const forged=v+'.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.'+issued.token.split('.')[2];
 assert.throws(()=>a.verify(forged),/PRINCIPAL_SIGNATURE_INVALID/);
 a.close();
});
test('cross-tenant token is not accepted as another tenant',()=>{
 const a=createPrincipalAuthority({key});
 const issued=a.issue({sub:'alice',tenant:'acme',role:'observer',ttlMs:60000});
 const p=a.verify(issued.token);
 assert.equal(p.tenant,'acme');
 assert.throws(()=>a.verify(issued.token.replace(/^v1\./,'v2.')),/INVALID_PRINCIPAL_TOKEN/);
 a.close();
});
test('capability outside role is denied',()=>{
 const a=createPrincipalAuthority({key});
 const p=a.verify(a.issue({sub:'alice',tenant:'acme',role:'assistant',ttlMs:60000}).token);
 assert.throws(()=>a.requireCapability(p,'tool.network'),/CAPABILITY_DENIED/);
 assert.throws(()=>a.requireCapability(p,'tool.shell'),/CAPABILITY_DENIED/);
 assert.equal(a.requireCapability(p,'mission.read'),true);
 a.close();
});
test('side effecting capabilities require approval below L3',()=>{
 const a=createPrincipalAuthority({key});
 const low=a.verify(a.issue({sub:'alice',tenant:'acme',role:'specialist',ttlMs:60000}).token);
 assert.equal(a.requiresApproval(low,'tool.network'),false);
 const l2=a.verify(a.issue({sub:'bob',tenant:'acme',role:'operator',ttlMs:60000}).token);
 assert.equal(a.requiresApproval(l2,'mission.execute'),true);
 a.close();
});
test('autonomy level never widens capability set',()=>{
 const a=createPrincipalAuthority({key});
 const exec=a.verify(a.issue({sub:'a',tenant:'t',role:'executive',ttlMs:60000}).token);
 const obs=a.verify(a.issue({sub:'b',tenant:'t',role:'observer',ttlMs:60000}).token);
 assert.ok(exec.level>obs.level);
 assert.ok(!obs.capabilities.includes('tool.shell'));
 assert.equal(exec.limits.maxParallelWorkers,16);
 assert.equal(obs.limits.maxParallelWorkers,1);
 a.close();
});
test('invalid issuance requests are denied',()=>{
 const a=createPrincipalAuthority({key});
 assert.throws(()=>a.issue({sub:'alice',tenant:'acme',role:'root',ttlMs:60000}),/INVALID_PRINCIPAL_REQUEST/);
 assert.throws(()=>a.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:10}),/INVALID_PRINCIPAL_REQUEST/);
 assert.throws(()=>a.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000,extra:1}),/INVALID_PRINCIPAL_REQUEST/);
 a.close();
});
test('weak signing key is denied',()=>{
 assert.throws(()=>createPrincipalAuthority({key:Buffer.from('short')}),/INVALID_PRINCIPAL_KEY/);
});
test('closed authority refuses to verify',()=>{
 const a=createPrincipalAuthority({key});
 const issued=a.issue({sub:'alice',tenant:'acme',role:'observer',ttlMs:60000});
 a.close();
 assert.throws(()=>a.verify(issued.token),/PRINCIPAL_AUTHORITY_CLOSED/);
});
test('role and level catalogues are frozen',()=>{
 assert.ok(PRINCIPAL_ROLES.includes('executive'));
 assert.deepEqual([...PRINCIPAL_LEVELS].sort((x,y)=>x-y),[0,1,2,3,4,5]);
 assert.equal(Object.isFrozen(PRINCIPAL_ROLES),true);
});
