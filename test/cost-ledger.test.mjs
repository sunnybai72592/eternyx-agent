import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openCostLedger,MICRO} from '../src/cost-ledger.mjs';
const scope={actor:'alice',tenant:'acme'};
const other={actor:'alice',tenant:'other'};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-cost-')),path=join(dir,'ledger.sqlite');
 const stores=[];const open=(o={})=>{const s=openCostLedger(path,o);stores.push(s);return s;};
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 return {open,dir,path};
}
test('mission opens with a ceiling and reserves against it',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',100*MICRO);
 const r=l.reserve(scope,'m1',40*MICRO);
 assert.equal(r.remainingMicro,60*MICRO);
 assert.equal(l.state(scope,'m1').reservedMicro,40*MICRO);
});
test('reservation beyond the ceiling is denied and leaves no partial state',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 assert.throws(()=>l.reserve(scope,'m1',11*MICRO),/COST_LIMIT_EXCEEDED/);
 assert.equal(l.state(scope,'m1').reservedMicro,0);
 assert.equal(l.charges(scope,'m1').length,0);
});
test('ceiling can never be raised by reopening the mission',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 const again=l.openMission(scope,'m1',999*MICRO);
 assert.equal(again.ceilingMicro,10*MICRO);
 assert.throws(()=>l.reserve(scope,'m1',11*MICRO),/COST_LIMIT_EXCEEDED/);
});
test('settlement above the reservation is refused',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 l.reserve(scope,'m1',5*MICRO);
 assert.throws(()=>l.settle(scope,'m1',6*MICRO),/SETTLEMENT_EXCEEDS_RESERVATION/);
 assert.equal(l.settle(scope,'m1',5*MICRO).settledMicro,5*MICRO);
});
test('tenant isolation: another tenant cannot spend the mission budget',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 assert.throws(()=>l.reserve(other,'m1',5*MICRO),/MISSION_NOT_OPEN/);
 assert.equal(l.state(other,'m1'),null);
});
test('actor isolation inside a tenant',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 assert.throws(()=>l.reserve({actor:'bob',tenant:'acme'},'m1',5*MICRO),/MISSION_NOT_OPEN/);
});
test('release cancels the mission and frees the reservation',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 l.reserve(scope,'m1',5*MICRO);
 const r=l.release(scope,'m1');
 assert.equal(r.releasedMicro,5*MICRO);
 assert.equal(l.state(scope,'m1').state,'cancelled');
 assert.throws(()=>l.reserve(scope,'m1',1),/MISSION_NOT_OPEN/);
});
test('charges are recorded with kind and amount',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 l.reserve(scope,'m1',3*MICRO);
 l.settle(scope,'m1',3*MICRO);
 const c=l.charges(scope,'m1');
 assert.deepEqual(c.map(x=>x.kind),['reserved','settled']);
 assert.equal(l.totals(scope).spentMicro,3*MICRO);
});
test('a charge spends money that was already reserved',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 l.reserve(scope,'m1',4*MICRO);
 const r=l.charge(scope,'m1',3*MICRO);
 assert.equal(r.chargedMicro,3*MICRO);
 assert.equal(r.remainingMicro,1*MICRO);
 assert.equal(l.state(scope,'m1').settledMicro,3*MICRO);
 assert.equal(l.state(scope,'m1').reservedMicro,1*MICRO);
 assert.deepEqual(l.charges(scope,'m1').map(c=>c.kind),['reserved','settled']);
});
test('a charge above the reserved amount is refused',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 l.reserve(scope,'m1',4*MICRO);
 assert.throws(()=>l.charge(scope,'m1',5*MICRO),/SETTLEMENT_EXCEEDS_RESERVATION/);
 assert.equal(l.state(scope,'m1').settledMicro,0);
 assert.equal(l.state(scope,'m1').reservedMicro,4*MICRO);
});
test('a charge without a reservation is refused',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 assert.throws(()=>l.charge(scope,'m1',1*MICRO),/SETTLEMENT_EXCEEDS_RESERVATION/);
 assert.equal(l.state(scope,'m1').settledMicro,0);
});
test('a charge against an unknown or closed mission is refused',t=>{
 const f=fixture(t),l=f.open();
 assert.throws(()=>l.charge(scope,'m1',1*MICRO),/MISSION_NOT_OPEN/);
 l.openMission(scope,'m1',10*MICRO);
 l.reserve(scope,'m1',2*MICRO);
 l.release(scope,'m1');
 assert.throws(()=>l.charge(scope,'m1',1*MICRO),/MISSION_NOT_OPEN/);
});
test('a charge is tenant isolated',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 l.reserve(scope,'m1',2*MICRO);
 assert.throws(()=>l.charge(other,'m1',1*MICRO),/MISSION_NOT_OPEN/);
});
test('invalid scope and amounts are denied',t=>{
 const f=fixture(t),l=f.open();
 l.openMission(scope,'m1',10*MICRO);
 assert.throws(()=>l.reserve({actor:'alice'},'m1',1),/INVALID_LEDGER_SCOPE/);
 assert.throws(()=>l.reserve(scope,'m1',0),/INVALID_COST_AMOUNT/);
 assert.throws(()=>l.reserve(scope,'m1',1.5),/INVALID_COST_AMOUNT/);
 assert.throws(()=>l.reserve(scope,'m1',-1),/INVALID_COST_AMOUNT/);
});
test('opening a mission with a negative ceiling is denied',t=>{
 const f=fixture(t),l=f.open();
 assert.throws(()=>l.openMission(scope,'m1',-1),/INVALID_COST_LIMIT/);
});
test('ledger refuses a foreign database file',t=>{
 const f=fixture(t);
 const db=new DatabaseSync(f.path);
 db.exec('CREATE TABLE other(x INTEGER);');
 db.close();
 assert.throws(()=>openCostLedger(f.path),/FOREIGN_LEDGER_DATABASE/);
});
test('clock going backwards is denied',t=>{
 const f=fixture(t);let t0=1000;
 const l=f.open({clock:()=>t0});
 l.openMission(scope,'m1',10*MICRO);
 t0=999;
 assert.throws(()=>l.reserve(scope,'m1',1),/INVALID_CLOCK/);
});
