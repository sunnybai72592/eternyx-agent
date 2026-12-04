import test from 'node:test';
import assert from 'node:assert/strict';
import {createMissionRuntime,executeMission} from '../src/core.mjs';
const c = {actor:'owner',tenant:'company-a',resource:'local-compute'};
const m = () => ({objective:'Calculate',tasks:[{id:'a',tool:'math.sum',input:{values:[1,2]}}]});
test('approved mission executes with scoped receipt',()=>{
 const r=createMissionRuntime(); const g=r.approve(c,m());
 const result=r.execute(c,g.grantId,m());
 assert.equal(result.receipts[0].output.sum,3);
 assert.equal(result.authorization.grantId,g.grantId);
 assert.equal(result.authorization.resource,'local-compute');
 assert.match(result.authorization.missionHash,/^[a-f0-9]{64}$/);
});
test('missing or forged grant denied',()=>{
 const r=createMissionRuntime();
 assert.throws(()=>r.execute(c,'unknown',m()),/GRANT_DENIED/);
});
test('grant is single use',()=>{
 const r=createMissionRuntime();const g=r.approve(c,m());
 r.execute(c,g.grantId,m());
 assert.throws(()=>r.execute(c,g.grantId,m()),/GRANT_INACTIVE/);
});
test('actor mismatch denied without consuming grant',()=>{
 const r=createMissionRuntime();const g=r.approve(c,m());
 assert.throws(()=>r.execute({...c,actor:'other'},g.grantId,m()),/GRANT_DENIED/);
 assert.equal(r.execute(c,g.grantId,m()).status,'completed');
});
test('tenant mismatch denied',()=>{
 const r=createMissionRuntime();const g=r.approve(c,m());
 assert.throws(()=>r.execute({...c,tenant:'company-b'},g.grantId,m()),/GRANT_DENIED/);
});
test('resource escalation denied',()=>{
 const r=createMissionRuntime();const g=r.approve(c,m());
 assert.throws(()=>r.execute({...c,resource:'production'},g.grantId,m()),/INVALID_SCOPE/);
});
test('mission modification denied',()=>{
 const r=createMissionRuntime();const g=r.approve(c,m());const changed=m();
 changed.tasks[0].input.values.push(100);
 assert.throws(()=>r.execute(c,g.grantId,changed),/MISSION_MISMATCH/);
 assert.equal(r.execute(c,g.grantId,m()).receipts[0].output.sum,3);
});
test('revocation enforced and cross-tenant revocation rejected',()=>{
 const r=createMissionRuntime();const g=r.approve(c,m());
 assert.throws(()=>r.revoke({...c,tenant:'company-b'},g.grantId),/GRANT_DENIED/);
 r.revoke(c,g.grantId);
 assert.throws(()=>r.execute(c,g.grantId,m()),/GRANT_INACTIVE/);
});
test('expiry boundary and clock rollback denied',()=>{
 let time=100;const r=createMissionRuntime({clock:()=>time});const g=r.approve(c,m(),10);
 time=99;assert.throws(()=>r.execute(c,g.grantId,m()),/GRANT_EXPIRED/);
 time=110;assert.throws(()=>r.execute(c,g.grantId,m()),/GRANT_EXPIRED/);
});
test('invalid TTL and context denied',()=>{
 const r=createMissionRuntime();
 for(const ttl of [0,-1,300001,1.5,Infinity])assert.throws(()=>r.approve(c,m(),ttl),/INVALID_TTL/);
 assert.throws(()=>r.approve({...c,admin:true},m()),/INVALID_SCOPE/);
});
test('external tools cannot receive approval',()=>{
 const r=createMissionRuntime();
 for(const tool of ['payments.send','shell.exec','amazon.list','cyber.scan']){
 const x=m();x.tasks[0].tool=tool;assert.throws(()=>r.approve(c,x),/TOOL_DENIED/);
 }
});
test('grant is bound to runtime and context copied',()=>{
 const r=createMissionRuntime();const context={...c};const g=r.approve(context,m());context.actor='changed';
 assert.throws(()=>createMissionRuntime().execute(c,g.grantId,m()),/GRANT_DENIED/);
 assert.equal(r.execute(c,g.grantId,m()).status,'completed');
});
test('capacity bounded and expired records pruned',()=>{
 let time=100;const r=createMissionRuntime({clock:()=>time});
 for(let i=0;i<256;i++)r.approve(c,m(),10);
 assert.throws(()=>r.approve(c,m(),10),/GRANT_CAPACITY/);
 time=110;assert.ok(r.approve(c,m(),10).grantId);
});
test('legacy local CLI path still uses Sentinel',()=>assert.ok(executeMission(m()).authorization.grantId));
