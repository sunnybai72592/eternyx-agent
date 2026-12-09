import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MODELS,VERSION,selectOfflineRoute} from '../src/intelligence-contract.mjs';
const record=JSON.parse(readFileSync(new URL('../docs/provider-qualification/openrouter-muse-2026-12-09.json',import.meta.url),'utf8'));

test('Phase 03A evidence remains research only, not an activation grant',()=>{
 assert.equal(record.schema,'eternyx-provider-qualification-v1');
 assert.equal(record.status,'research-only');
 const expected=['liveInferenceAuthorized','customerTrafficAuthorized','privateDataAuthorized','toolExecutionAuthorized','paidFallbackAuthorized','modelFallbackAuthorized','providerFallbackAuthorized','rawApiResaleAuthorized','redTeamAuthorized'];
 assert.deepEqual(Object.keys(record.activation).sort(),['mockTransportReviewAllowed',...expected].sort());
 for(const key of expected)assert.equal(record.activation[key],false,key);
 assert.equal(record.activation.mockTransportReviewAllowed,true);
 assert.equal(record.limits.approvedSpendMicroUsd,0);
 assert.equal(record.limits.creditPurchaseAuthorized,false);
 assert.equal(record.limits.autoRechargeAuthorized,false);
});

test('candidate identifier remains separate from dormant shared contract alias',()=>{
 assert.equal(record.candidate.modelId,'meta/muse-ember-1.1:free');
 assert.equal(record.candidate.endpoint,'https://openrouter.ai/api/v1/chat/completions');
 const model=MODELS.find(m=>m.id===record.candidate.alias);
 assert.equal(model.status,'candidate');
 assert.equal(model.pricing,'unverified');
 assert.throws(()=>selectOfflineRoute({schema:VERSION,requestId:'qualification-fixture',capability:'text',modelId:model.id,dataClass:'synthetic',maxOutputTokens:64,maxCostMicroUsd:0,messages:[{role:'user',content:'Synthetic fixture'}]}),{message:'INTELLIGENCE_PROVIDER_DORMANT'});
});

test('planning quotas do not assume account verification or purchased credits',()=>{
 const l=record.limits;
 assert.equal(l.actualAccountQuotaVerified,false);
 assert.ok(l.planningRequestsPerDay>0&&l.planningRequestsPerDay<l.documentedFreeVariantRequestsPerDay);
 assert.ok(l.planningRequestsPerMinute>0&&l.planningRequestsPerMinute<l.documentedFreeVariantRequestsPerMinute);
 assert.equal(l.planningConcurrentRequests,1);
});

test('every live qualification gate is still explicitly pending',()=>{
 assert.equal(record.gates.length,10);
 assert.equal(new Set(record.gates.map(g=>g.id)).size,10);
 assert.ok(record.gates.every(g=>g.status==='pending'));
 for(const key of ['liveQualification','commercialEligibility','geographicEligibility','endpointPrivacyEligibility'])assert.equal(record.candidate[key],'pending');
 assert.ok(record.evidenceLimits.length>=4);
});
