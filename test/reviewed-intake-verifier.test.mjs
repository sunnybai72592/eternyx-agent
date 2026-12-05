import test from 'node:test';
import assert from 'node:assert/strict';
import {createReviewedIntake} from '../src/reviewed-mission-intake.mjs';
import {verifyReviewedIntakeRecord,parseReviewedIntakeRecord} from '../src/reviewed-intake-verifier.mjs';
const owner={actor:'operator',tenant:'local',resource:'local-compute'};
async function fixture(){const s=createReviewedIntake({context:owner,adapter:{generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'sum',tool:'math.sum',input:{values:[2,3]}}]})}});const r=await s.prepare({objective:'sum 2 and 3',evidenceIds:['source-1']});s.approve(r.review.reviewHash);return {record:s.execute(),anchor:r.review.reviewHash}}
test('real completed record round trip',async()=>{const {record,anchor}=await fixture();const r=verifyReviewedIntakeRecord(parseReviewedIntakeRecord(JSON.stringify(record)),anchor,owner);assert.equal(r.consistent,true);assert.equal(r.authenticityVerified,false)});
for(const [name,mutate] of [
 ['state',r=>r.state='approved'],['scope',r=>r.review.owner.actor='other'],['evidence',r=>r.review.evidenceIds.push('new')],['budget',r=>r.review.limits.costUsd=1],['allocation',r=>r.review.allocations[0].worker='remote'],['result binding',r=>r.result.reviewHash='0'.repeat(64)],['receipt',r=>r.result.execution.receipts[0].output.sum=99],['authorization',r=>r.result.execution.authorization.missionHash='0'.repeat(64)]
])test('reject altered '+name,async()=>{const {record,anchor}=await fixture();mutate(record);assert.throws(()=>verifyReviewedIntakeRecord(record,anchor,owner))});
test('reject oversized and malformed JSON',()=>{assert.throws(()=>parseReviewedIntakeRecord(' '.repeat(1048577)),/RECORD_TOO_LARGE/);assert.throws(()=>parseReviewedIntakeRecord('{'))});
