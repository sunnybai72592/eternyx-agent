import test from 'node:test';
import assert from 'node:assert/strict';
import { runVerifiedObjective } from '../src/verified-objective.mjs';
import { createAgentAuthorizer } from '../src/agent-authorization.mjs';

function options(tool, args, final) {
  const transport = {
    async complete(request) {
      if (!tool || request.messages.at(-1).role === 'tool') return { text: final, toolCalls: [] };
      return { text: null, toolCalls: [{ id: 'operation', name: tool, arguments: args }] };
    }
  };
  return { transport, authorizer: createAgentAuthorizer() };
}

for (const [objective, tool, input, output] of [
  ['Sum [3,-7]', 'math.sum', { values: [3,-7] }, { sum: -4 }],
  ['Summarize [3,1]', 'math.summary', { values: [3,1] }, { count: 2, sum: 4, min: 1, max: 3 }],
  ['Total columns [[3,1],[2,6]]', 'data.columnTotals', { rows: [[3,1],[2,6]] }, { rowCount: 2, totals: [5,7] }]
]) {
  test(objective, async () => {
    const result = await runVerifiedObjective(objective, options(tool, input, JSON.stringify(output)));
    assert.equal(result.objectiveVerified, true);
    assert.equal(result.status, 'completed');
  });
}

for (const [name, tool, input, final, reason] of [
  ['correct guess without execution', null, null, '{"sum":5}', 'OBJECTIVE_EVIDENCE_MISMATCH'],
  ['different inputs with the same sum', 'math.sum', { values: [5] }, '{"sum":5}', 'OBJECTIVE_EVIDENCE_MISMATCH'],
  ['correct receipt with a false answer', 'math.sum', { values: [2,3] }, '{"sum":6}', 'OBJECTIVE_ANSWER_MISMATCH'],
  ['unapproved tool', 'math.summary', { values: [2,3] }, '{"sum":5}', 'OBJECTIVE_EVIDENCE_MISMATCH']
]) {
  test(name, async () => {
    const result = await runVerifiedObjective('Sum [2,3]', options(tool, input, final));
    assert.equal(result.status, 'incomplete');
    assert.equal(result.objectiveVerified, false);
    assert.equal(result.conversationComplete, true);
    assert.equal(result.reason, reason);
  });
}

test('reject unsupported or malformed requests before inference', async () => {
  for (const request of ['Sum [2] and email it', 'Sum ["5"]', 'Sum [1,]', 'Total columns [[2],[1,3]]']) {
    await assert.rejects(runVerifiedObjective(request, {}), /UNSUPPORTED_VERIFIED_OBJECTIVE|INVALID_OBJECTIVE_INPUT/);
  }
});

test('wrong but numerically equivalent literal input is blocked before grants and ledger admission',async()=>{
 const opts=options('math.sum',{values:[5]},'{"sum":5}');
 let claims=0;
 const ledger={openRun(){return {claim(){claims++;throw Error('UNEXPECTED_CLAIM')}}}};
 const run=await runVerifiedObjective('Sum [2,3]',{...opts,ledger});
 assert.equal(run.status,'incomplete');assert.equal(run.receipts.length,0);
 assert.equal(run.refusals[0].reason,'OBJECTIVE_CALL_DENIED');
 assert.equal(opts.authorizer.stats().grants,0);assert.equal(claims,0);
});
const first={id:'columns',name:'data.columnTotals',arguments:{rows:[[3,1],[2,6]]}};
const next=(name='math.sum',values=[5,7])=>({id:'aggregate',name,arguments:{values}});
const turns=(...items)=>{
 const authorizer=createAgentAuthorizer();let i=0;
 const requests=[];
 return {authorizer,requests,transport:{async complete(request){requests.push(request);return items[i++];}}};
};
const tool=(...toolCalls)=>({text:null,toolCalls});
const finish=output=>({text:JSON.stringify(output),toolCalls:[]});
const columns={rowCount:2,totals:[5,7]};
for(const [verb,name,aggregate] of [['Sum','math.sum',{sum:12}],['Summarize','math.summary',{count:2,sum:12,min:5,max:7}]]){
 test(verb+' column totals: separate model turns consume verified dependency',async()=>{
  const opts=turns(tool(first),tool(next(name)),finish({columns,aggregate}));
  const run=await runVerifiedObjective(verb+' column totals [[3,1],[2,6]]',opts);
  assert.equal(run.status,'completed');assert.equal(run.objectiveVerified,true);
  assert.equal(run.receipts.length,2);assert.equal(opts.authorizer.stats().grants,2);
  assert.deepEqual(JSON.parse(opts.requests[1].messages.at(-1).content),columns);
  assert.deepEqual(JSON.parse(opts.requests[2].messages.at(-1).content),aggregate);
  assert.equal(run.turns[0].calls[0].outcome,'executed');assert.equal(run.turns[1].calls[0].outcome,'executed');
 });
}
for(const [name,proposals,grants] of [
 ['out of order',[tool(next()),finish({columns,aggregate:{sum:12}})],0],
 ['same-turn speculation',[tool(first,next()),finish({columns,aggregate:{sum:12}})],0],
 ['wrong derived inputs with same answer',[tool(first),tool(next('math.sum',[6,6])),finish({columns,aggregate:{sum:12}})],1],
 ['wrong first table with same totals',[tool({...first,arguments:{rows:[[5,7]]}}),finish({columns,aggregate:{sum:12}})],0],
 ['omitted aggregate',[tool(first),finish({columns,aggregate:{sum:12}})],1],
 ['wrong final despite valid receipts',[tool(first),tool(next()),finish({columns,aggregate:{sum:99}})],2]
]){
 test('chained objective refuses '+name,async()=>{
  const opts=turns(...proposals);const run=await runVerifiedObjective('Sum column totals [[3,1],[2,6]]',opts);
  assert.equal(run.status,'incomplete');assert.equal(run.objectiveVerified,false);assert.equal(opts.authorizer.stats().grants,grants);assert.equal(run.receipts.length,grants);
 });
}
test('malformed chained objective fails before model contact',async()=>{
 const opts=turns();
 await assert.rejects(runVerifiedObjective('Sum column totals [[1],[2,3]]',opts),/INVALID_OBJECTIVE_INPUT/);
 assert.equal(opts.requests.length,0);
});

for (const [objective, toolName, args, answer] of [
  ['Measure text "red blue"', 'text.stats', { text: 'red blue' }, { characters: 8, words: 2, lines: 1 }],
  ['Measure text ""', 'text.stats', { text: '' }, { characters: 0, words: 0, lines: 0 }],
  ['Measure text ' + JSON.stringify('😀\r\nx'), 'text.stats', { text: '😀\r\nx' }, { characters: 4, words: 2, lines: 2 }],
  ['Count occurrences ["aa","aaaAA"]', 'text.find', { text: 'aaaAA', query: 'aa' }, { count: 1 }],
  ['Count occurrences ["a","ba"]', 'text.find', { query: 'a', text: 'ba' }, { count: 1 }]
]) test(objective, async () => {
  const run = await runVerifiedObjective(objective, options(toolName, args, JSON.stringify(answer)));
  assert.equal(run.objectiveVerified, true);
  assert.deepEqual(run.receipts[0].output, answer);
});

test('substituted text giving an identical count is denied before authorization', async () => {
  const opts = options('text.find', { text: 'bb', query: 'b' }, '{"count":2}');
  const result = await runVerifiedObjective('Count occurrences ["a","aa"]', opts);
  assert.equal(result.objectiveVerified, false);
  assert.equal(opts.authorizer.stats().grants, 0);
});
test('refuse malformed or ambiguous text commands before any model call', async () => {
  for (const objective of ['Measure text 7', 'Measure text "ok" then send', 'Count occurrences ["","abc"]',
    'Count occurrences ["x"]', 'Count occurrences ["x","abc","extra"]', 'Measure text ' + JSON.stringify('\ud800')]) {
    await assert.rejects(runVerifiedObjective(objective, {}), /INVALID_OBJECTIVE_INPUT/);
  }
});
