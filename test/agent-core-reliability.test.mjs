import test from 'node:test';
import assert from 'node:assert/strict';
import {createAgentLoop} from '../src/agent-loop.mjs';
import {createAgentAuthorizer} from '../src/agent-authorization.mjs';
import {buildRequest,assistantCallMessage,toolResultMessage,snapshotTurn} from '../src/model-protocol.mjs';
const call=(id='a',values=[1,2])=>({id,name:'math.sum',arguments:{values}});
const turn=(...toolCalls)=>({text:null,toolCalls});
const final={text:'Done',toolCalls:[]};
const req=messages=>buildRequest({system:'s',messages,tools:[],maxTokens:64});
function fixture(responses,opts={}){
 const seen=[],authorizer=opts.authorizer??createAgentAuthorizer();
 const transport={async complete(r){seen.push(r);return responses[seen.length-1]}};
 return {loop:createAgentLoop({transport,authorizer,...opts}),seen,authorizer};
}
test('complete assistant call and correlated verified observation survive next turn',async()=>{
 const c=call(),f=fixture([turn(c),final]),r=await f.loop.run('sum');
 assert.deepEqual(f.seen[1].messages[1],assistantCallMessage(turn(c)));
 assert.equal(f.seen[1].messages[2].toolCallId,c.id);
 assert.equal(JSON.parse(f.seen[1].messages[2].content).sum,3);
 assert.equal(r.conversationComplete,true);
 assert.equal(r.objectiveVerified,false);
 assert.equal(r.evidence,'verified-tool-receipts');
});
test('history rejects orphan, missing, wrong-name, duplicate and interleaved results',()=>{
 const u={role:'user',content:'go'},c=call(),a=assistantCallMessage(turn(c)),t=toolResultMessage(c,'3');
 for(const m of [[u,t],[u,a],[u,a,{...t,name:'text.find'}],[u,a,t,t],[u,a,u,t],[u,a,t,a,t]])assert.throws(()=>req(m),/INVALID_TOOL_HISTORY|DUPLICATE_TOOL_CALL_ID/);
 assert.equal(req([u,a,t]).messages.length,3);
});
test('cross-turn replay rejects entire batch before any new grant',async()=>{
 const f=fixture([turn(call()),turn(call('fresh'),call())]);
 const r=await f.loop.run('go');
 assert.equal(r.reason,'DUPLICATE_TOOL_CALL_ID');
 assert.equal(r.status,'failed');
 assert.equal(r.receipts.length,1);
 assert.equal(f.authorizer.stats().grants,1);
});
test('proposal cap includes refused calls and does not partially execute a batch',async()=>{
 const f=fixture([turn({...call(),name:'shell.exec'}),turn(call('b'),call('c'))],{maxCalls:2});
 const r=await f.loop.run('go');
 assert.equal(r.reason,'CALL_LIMIT_REACHED');
 assert.equal(r.refusals.length,1);
 assert.equal(f.authorizer.stats().grants,0);
});
test('trusted allowlist narrows offered and executable tools',async()=>{
 const f=fixture([turn(call()),final],{allowedTools:['text.find']});
 const r=await f.loop.run('go');
 assert.deepEqual(f.seen[0].tools.map(t=>t.name),['text.find']);
 assert.equal(r.receipts.length,0);
 assert.equal(r.evidence,'contains-refusals');
 assert.equal(f.authorizer.stats().grants,0);
});
test('mismatched authorization and repeated grants do not execute',async()=>{
 const a={authorize:c=>({decision:'approved',callId:c.id,tool:c.name,arguments:c.arguments,grantId:'same'})};
 const f=fixture([turn(call('a'),call('b')),final],{authorizer:a});
 const r=await f.loop.run('go');
 assert.equal(r.receipts.length,1);
 assert.equal(r.refusals[0].reason,'AUTHORIZATION_BINDING_DENIED');
 const g=fixture([turn(call()),final],{authorizer:{authorize:c=>({...a.authorize(c),callId:'wrong'})}});
 assert.equal((await g.loop.run('go')).receipts.length,0);
});
test('malformed responses retain prior receipts and fail closed',async()=>{
 const f=fixture([turn(call()),{text:5,toolCalls:[]}]);
 const r=await f.loop.run('go');
 assert.equal(r.status,'failed');
 assert.equal(r.receipts.length,1);
 assert.equal(r.conversationComplete,false);
});
test('no tool evidence and empty final answers are distinguishable',async()=>{
 const f=fixture([final]),r=await f.loop.run('go');
 assert.equal(r.evidence,'no-tool-evidence');
 assert.equal(r.objectiveVerified,false);
 assert.equal((await fixture([{text:null,toolCalls:[]}]).loop.run('go')).reason,'EMPTY_FINAL_ANSWER');
});
test('model data is snapshotted deeply with JSON-only bounds',()=>{
 const c=call(),s=snapshotTurn(turn(c));
 c.arguments.values.push(4);
 assert.deepEqual(s.toolCalls[0].arguments.values,[1,2]);
 assert.ok(Object.isFrozen(s.toolCalls[0].arguments.values));
 assert.throws(()=>snapshotTurn(turn(call('a',[NaN]))),/INVALID_TOOL_ARGUMENTS/);
 let nested={};for(let i=0;i<20;i++)nested={nested};
 assert.throws(()=>snapshotTurn(turn({...call(),arguments:nested})),/TOOL_ARGUMENT_LIMIT/);
});
test('invalid configuration cannot widen catalog or call ceiling',()=>{
 for(const opts of [{maxCalls:0},{maxCalls:65},{allowedTools:['shell.exec']},{allowedTools:['math.sum','math.sum']}])assert.throws(()=>fixture([final],opts),/INVALID_/);
});
