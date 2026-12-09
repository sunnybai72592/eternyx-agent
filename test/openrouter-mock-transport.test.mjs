import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildMockRequest,parseMockResponse,PROFILE,SCHEMA,ENDPOINT,TIMEOUT_MS} from '../src/openrouter-mock-transport.mjs';
import {VERSION,selectOfflineRoute} from '../src/intelligence-contract.mjs';

const fixture=()=>JSON.parse(readFileSync(new URL('./fixtures/openrouter-mock-v1.json',import.meta.url),'utf8'));
const withData=(e,change)=>({...e,body:JSON.stringify(change(JSON.parse(e.body)))});
function rejected(input,envelope,code){
 const out=parseMockResponse(input,envelope);
 assert.deepEqual(out,{schema:SCHEMA,mode:'mock-only',requestId:input.requestId,modelAlias:PROFILE.alias,status:'failed',text:null,usage:{inputTokens:null,outputTokens:null,totalTokens:null,costCredits:null,source:'unknown'},error:{code,outcome:'simulated-uncertain'},reconciliationRequired:true,externalDispatch:false,retryAllowed:false});
}

test('fixed request has exactly one model and provider, zero ceilings and no authorization header',()=>{
 const {input}=fixture(), out=buildMockRequest(input);
 assert.equal(out.externalDispatch,false);
 assert.equal(out.timeoutMs,25000);
 assert.deepEqual(out.request,{url:ENDPOINT,method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:{model:'meta/muse-ember-1.1:free',messages:[{role:'system',content:'Answer the synthetic fixture concisely.'},{role:'user',content:'Return the text Hello fixture.'}],stream:false,max_completion_tokens:128,provider:{only:['meta'],allow_fallbacks:false,require_parameters:true,data_collection:'deny',max_price:{prompt:0,completion:0,request:0,image:0}}}});
});

test('admission rejects live mode, other models, arbitrary messages, headers and endpoints',()=>{
 const {input}=fixture();
 for(const patch of [{mode:'live'},{modelAlias:'flint'},{modelAlias:'fixture-text'},{fixtureId:'private'},{requestId:'bad/id'},{messages:[{role:'user',content:'private'}]},{apiKey:'placeholder'},{url:'https://example.test'},{maxCostMicroUsd:1},{headers:{}},{provider:['other']},{stream:true},{tools:[]}]){
  assert.throws(()=>buildMockRequest({...input,...patch}),{message:'OPENROUTER_MOCK_ADMISSION_DENIED'});
 }
});

test('shared contract still denies external routing',()=>{
 assert.throws(()=>selectOfflineRoute({schema:VERSION,requestId:'fixture',capability:'text',modelId:'muse-ember',dataClass:'synthetic',maxOutputTokens:64,maxCostMicroUsd:0,messages:[{role:'user',content:'Synthetic fixture'}]}),{message:'INTELLIGENCE_PROVIDER_DORMANT'});
});

test('successful synthetic response carries explicit consistent simulated zero usage',()=>{
 const {input,envelope}=fixture();
 assert.deepEqual(parseMockResponse(input,envelope),{schema:SCHEMA,mode:'mock-only',requestId:input.requestId,modelAlias:'muse-ember',status:'complete',text:'Hello fixture',usage:{inputTokens:16,outputTokens:3,totalTokens:19,costCredits:0,source:'synthetic'},error:null,reconciliationRequired:false,externalDispatch:false,retryAllowed:false});
});

test('simulated timeout, network, redirects and status errors never retry or refund',()=>{
 const {input,envelope}=fixture();
 rejected(input,{...envelope,elapsedMs:TIMEOUT_MS},'timeout');
 rejected(input,{...envelope,kind:'network-error'},'network');
 for(const [status,code] of [[301,'rejected'],[400,'rejected'],[401,'configuration'],[403,'configuration'],[429,'rate-limit'],[500,'unavailable'],[503,'unavailable']]){
  rejected(input,{...envelope,status,body:'private raw error text'},code);
 }
});

test('malformed, oversized or streaming envelopes are rejected',()=>{
 const {input,envelope}=fixture();
 for(const patch of [{body:'{'},{body:'x'.repeat(524289)},{body:'é'.repeat(262145)},{body:'[]'},{body:'null'},{body:'\ud800'},{contentType:'text/event-stream'},{contentType:'text/html'},{status:0},{elapsedMs:-1},{extra:true}]){
  rejected(input,{...envelope,...patch},'invalid-response');
 }
});

test('provider, model and generation identity must match the proposed mock profile',()=>{
 const {input,envelope}=fixture();
 for(const patch of [{model:'meta/muse-ember-1.1'},{model:'openrouter/free'},{provider:'Other'},{provider:undefined},{id:'raw/private'},{error:{message:'private'}}]){
  rejected(input,withData(envelope,d=>({...d,...patch})),'invalid-response');
 }
});

test('one finished assistant text choice only, no partial or executable content',()=>{
 const {input,envelope}=fixture();
 const change=patch=>withData(envelope,d=>({...d,choices:[{...d.choices[0],...patch}]}));
 rejected(input,change({finish_reason:'length'}),'truncated');
 for(const patch of [{finish_reason:'tool_calls'},{finish_reason:null},{index:1},{message:{role:'tool',content:'x'}},{message:{role:'assistant',content:' '}},{message:{role:'assistant',content:'x'.repeat(32769)}},{message:{role:'assistant',content:'x',tool_calls:[{id:'1'}]}},{message:{role:'assistant',content:'x',function_call:{name:'tool'}}},{message:{role:'assistant',content:'x',refusal:'no'}}]){
  rejected(input,change(patch),'invalid-response');
 }
 rejected(input,withData(envelope,d=>({...d,choices:[...d.choices,...d.choices]})),'invalid-response');
});

test('missing, positive, contradictory or unverified usage requires reconciliation',()=>{
 const {input,envelope}=fixture();
 for(const patch of [{cost:undefined},{cost:null},{cost:'0'},{cost:0.000001},{cost:-1},{prompt_tokens:-1},{completion_tokens:129},{completion_tokens:0},{total_tokens:2},{is_byok:true},{cost_details:{upstream_inference_cost:0.01}},{cost_details:{upstream_inference_cost:null}}]){
  rejected(input,withData(envelope,d=>({...d,usage:{...d.usage,...patch}})),'usage-unverified');
 }
 rejected(input,withData(envelope,d=>({...d,usage:undefined})),'usage-unverified');
});

test('reasoning and raw upstream metadata are not forwarded; descriptors are detached',()=>{
 const {input,envelope}=fixture();
 const modified=withData(envelope,d=>({...d,privateMetadata:'never expose',choices:[{...d.choices[0],message:{...d.choices[0].message,reasoning:'never expose'}}]}));
 assert.equal(JSON.stringify(parseMockResponse(input,modified)).includes('never expose'),false);
 const first=buildMockRequest(input);first.request.body.provider.only.push('other');
 assert.deepEqual(buildMockRequest(input).request.body.provider.only,['meta']);
});
