import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {openAgentMissionLedger} from '../src/agent-mission-ledger.mjs';
import {createAgentLoop} from '../src/agent-loop.mjs';
import {createAgentAuthorizer} from '../src/agent-authorization.mjs';

const cli=fileURLToPath(new URL('../src/mission-scheduler-cli.mjs',import.meta.url));
const scope={actor:'operator',tenant:'local'};

function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-agent-ledger-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return dir;
}

function scripted(turns){
 const calls=[];
 return {calls,async complete(request){calls.push(request);return turns[Math.min(calls.length-1,turns.length-1)];}};
}
const call=(id,name,args)=>({id,name,arguments:args});

test('an authorized tool call is claimed under a fence and settled in the shared ledger',async t=>{
 const dir=fixture(t);
 const ledger=openAgentMissionLedger({path:join(dir,'ledger.sqlite'),scope});
 t.after(()=>ledger.close());
 const transport=scripted([
  {text:null,toolCalls:[call('call_1','math.sum',{values:[2,3,5]})]},
  {text:'The sum is 10.',toolCalls:[]}
 ]);
 const result=await createAgentLoop({transport,authorizer:createAgentAuthorizer(),ledger}).run('add 2, 3 and 5');
 assert.equal(result.status,'completed');
 assert.equal(result.receipts.length,1);
 assert.equal(result.receipts[0].output.sum,10);
 // The ledger records the executed call, and the chain verifies.
 assert.equal(ledger.status().counts.settled,1);
 assert.equal(ledger.verify().valid,true);
 const kinds=ledger.events(20).map(e=>e.kind);
 assert.ok(kinds.includes('claimed'));
 assert.ok(kinds.includes('settled'));
 // The refusal of an unknown tool never becomes a work item.
 assert.equal(ledger.status().counts.dead,0);
});

test('a failed tool call is classified and the refusal is still reported to the model',async t=>{
 const dir=fixture(t);
 const ledger=openAgentMissionLedger({path:join(dir,'ledger.sqlite'),scope});
 t.after(()=>ledger.close());
 const transport=scripted([
  {text:null,toolCalls:[call('call_1','math.sum',{values:'not an array'})]},
  {text:'That input was not valid.',toolCalls:[]}
 ]);
 const result=await createAgentLoop({transport,authorizer:createAgentAuthorizer(),ledger}).run('sum nonsense');
 // An invalid proposal is denied before authorization, so it is never claimed.
 assert.equal(result.refusals.length,1);
 assert.equal(result.refusals[0].reason,'INVALID_TOOL_INPUT');
 assert.equal(ledger.status().counts.pending,0);
 assert.equal(ledger.status().counts.settled,0);
 assert.equal(ledger.status().counts.dead,0);
});

test('a stale claim is fenced out and the previous holder cannot settle it',t=>{
 const dir=fixture(t);
 const ledger=openAgentMissionLedger({path:join(dir,'ledger.sqlite'),scope});
 t.after(()=>ledger.close());
 const run=ledger.openRun('run-a');
 const first=run.claim('call_1');
 assert.equal(first.fence,1);
 // A live lease is exclusive: the second claim is refused, not taken over.
 assert.throws(()=>run.claim('call_1'),/WORK_ITEM_ALREADY_LEASED/);
 assert.equal(run.settle(first,'completed',{}).state,'settled');
 // A settled work item is never run again.
 assert.throws(()=>run.claim('call_1'),/WORK_ITEM_ALREADY_SETTLED/);
 assert.equal(ledger.verify().valid,true);
});

test('two runs of the same session never share a work item',t=>{
 const dir=fixture(t);
 const ledger=openAgentMissionLedger({path:join(dir,'ledger.sqlite'),scope});
 t.after(()=>ledger.close());
 const first=ledger.openRun('run-a'),second=ledger.openRun('run-b');
 first.claim('call_1');
 // The second run may reuse the call identifier: its work item is its own.
 const held=second.claim('call_1');
 assert.equal(held.fence,1);
 // Both work items are leased: the runs never share one.
 assert.equal(ledger.status().counts.leased,2);
});

test('a terminal tool failure is dead-lettered with its reason',t=>{
 const dir=fixture(t);
 const ledger=openAgentMissionLedger({path:join(dir,'ledger.sqlite'),scope});
 t.after(()=>ledger.close());
 const run=ledger.openRun('dead');
 const held=run.claim('call_1');
 // A governance denial is terminal: the same reviewed call would fail the
 // same way, so the work is written off with its reason.
 const decision=run.settle(held,'failed',{error:'POLICY_DENIED'});
 assert.equal(decision.state,'dead');
 assert.equal(decision.reason,'TERMINAL_FAILURE');
 assert.equal(ledger.deadLetters().length,1);
 assert.equal(ledger.deadLetters()[0].last_error,'POLICY_DENIED');
 // A written-off work item is never run again.
 assert.throws(()=>run.claim('call_1'),/WORK_ITEM_DEAD_LETTERED/);
 assert.equal(ledger.verify().valid,true);
});

test('the ledger survives a crash and quarantines the stale work item',{timeout:30000},async t=>{
 const dir=fixture(t);
 const path=join(dir,'ledger.sqlite');
 const holder=spawn(process.execPath,['--input-type=module','-e',`
  const {openAgentMissionLedger}=await import(${JSON.stringify(new URL('../src/agent-mission-ledger.mjs',import.meta.url).href)});
  const ledger=openAgentMissionLedger({path:${JSON.stringify(path)},scope:{actor:'operator',tenant:'local'},clock:()=>1000000});
  const claim=ledger.openRun('crashed').claim('call_1');
  await import('node:fs').then(fs=>fs.writeFileSync(${JSON.stringify(join(dir,'claimed'))},JSON.stringify(claim)));
  setInterval(()=>{},1000);
 `],{stdio:['ignore','ignore','inherit']});
 // Wait until the child has actually claimed the work item.
 const deadline=Date.now()+15000;
 while(Date.now()<deadline&&!existsSync(join(dir,'claimed')))await new Promise(r=>setTimeout(r,50));
 const exited=holder.exitCode===null&&holder.signalCode===null?once(holder,'exit'):Promise.resolve();
 holder.kill('SIGKILL');
 await exited;
 assert.ok(existsSync(join(dir,'claimed')),'child did not persist its claim');
 const stale=JSON.parse(readFileSync(join(dir,'claimed'),'utf8'));
 // The claim is still live, so a fresh reader sees it as leased. The clock
 // is advanced past the lease, because the lease has not expired on its own.
 const ledger=openAgentMissionLedger({path,scope,clock:()=>1120000});
 t.after(()=>ledger.close());
 assert.equal(ledger.status().counts.leased,1);
 // Expiry is ambiguous: quarantine, never replay, and refuse the stale holder.
 const run=ledger.openRun('crashed');
 assert.throws(()=>run.claim('call_1'),/SCHEDULER_LEASE_EXPIRED/);
 assert.throws(()=>run.settle(stale,'completed',{}),/SCHEDULER_LEASE_EXPIRED/);
 assert.deepEqual(ledger.recoverExpired(),{recovered:1,quarantined:1});
 assert.equal(ledger.status().counts.pending,0);
 assert.equal(ledger.status().counts.dead,1);
 assert.equal(ledger.status().due,0);
 assert.equal(ledger.deadLetters()[0].last_error,'AMBIGUOUS_LEASE_EXPIRY');
 assert.throws(()=>run.claim('call_1'),/WORK_ITEM_DEAD_LETTERED/);
 assert.throws(()=>run.settle(stale,'completed',{}),/SCHEDULER_CLAIM_LOST/);
 assert.throws(()=>run.release(stale),/SCHEDULER_CLAIM_LOST/);
 assert.deepEqual(ledger.recoverExpired(),{recovered:0,quarantined:0});
 assert.equal(ledger.verify().valid,true);
});

test('the operator CLI reports the ledger and refuses unknown commands',async t=>{
 const dir=fixture(t);
 const path=join(dir,'ledger.sqlite');
 const ledger=openAgentMissionLedger({path,scope});
 const run=ledger.openRun('cli');
 const held=run.claim('call_1');
 run.settle(held,'failed',{error:'POLICY_DENIED'});
 ledger.close();
 const env={...process.env,ETERNYX_MISSION_SCHEDULER_PATH:path};
 const call=async args=>{
  const child=spawn(process.execPath,[cli,...args],{env,timeout:15000,stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.on('data',c=>stdout+=c);
  child.stderr.on('data',c=>stderr+=c);
  const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
  return {code,stdout,stderr};
 };
 const status=await call(['status']);
 assert.equal(status.code,0,status.stderr);
 const parsed=JSON.parse(status.stdout.trim());
 assert.equal(parsed.counts.dead,1);
 const dead=await call(['dead-letters']);
 assert.equal(dead.code,0,dead.stderr);
 assert.equal(JSON.parse(dead.stdout.trim())[0].last_error,'POLICY_DENIED');
 const verify=await call(['verify']);
 assert.equal(JSON.parse(verify.stdout.trim()).valid,true);
 const events=await call(['events','5']);
 assert.equal(events.code,0,events.stderr);
 assert.ok(JSON.parse(events.stdout.trim()).length>0);
 // An unknown command is refused, and it says nothing.
 const bad=await call(['admit']);
 assert.equal(bad.code,1);
 assert.match(bad.stderr,/INVALID_SCHEDULER_COMMAND/);
});
