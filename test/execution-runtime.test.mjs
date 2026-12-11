import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createPrincipalAuthority} from '../src/principal.mjs';
import {openCostLedger} from '../src/cost-ledger.mjs';
import {openAuditChain} from '../src/audit-chain.mjs';
import {createExecutionRuntime,defineCommand} from '../src/execution-runtime.mjs';
import {createOsSandbox,probeOsSandbox,OS_SANDBOX_SCHEMA,OS_SANDBOX_NAMESPACES} from '../src/os-sandbox.mjs';

const key=Buffer.from('e'.repeat(32));
const node=process.execPath;
const uuid='11111111-2222-4333-8444-555555555555';

const contract=(o={})=>({mission_id:uuid,objective:'Run a reviewed command',owner_id:'alice',autonomy_level:2,execution_mode:'bounded', authorized_tools:['shell.echo','shell.slow','shell.flood','shell.exit7','shell.env','shell.paths'],authorized_resources:['local-compute'],constraints:{maximum_cost_usd:1,maximum_parallel_workers:1,production_access:false,external_transactions:false},approval_required:true,verification_required:true,checkpointing_enabled:false,status:'planned',...o});

function commands(){
 return [
  defineCommand({id:'echo',program:node,args:['-e','process.stdout.write(String(process.argv[1]??""))',''],inputs:[{name:'value',at:2,pattern:'^[A-Za-z0-9 ._-]{1,64}$'}],cost_micro:100,micro_per_kib:10,max_output_bytes:4096,timeout_ms:5000}),
  defineCommand({id:'slow',program:node,args:['-e','setTimeout(()=>{},10000)'],cost_micro:100,micro_per_kib:0,max_output_bytes:4096,timeout_ms:300}),
  defineCommand({id:'flood',program:node,args:['-e','process.stdout.write("x".repeat(200000))'],cost_micro:100,micro_per_kib:0,max_output_bytes:1024,timeout_ms:5000}),
  defineCommand({id:'exit7',program:node,args:['-e','process.exit(7)'],cost_micro:100,micro_per_kib:0,max_output_bytes:4096,timeout_ms:5000}),
  defineCommand({id:'env',program:node,args:['-e','process.stdout.write(JSON.stringify(process.env))'],cost_micro:100,micro_per_kib:0,max_output_bytes:4096,timeout_ms:5000}),
  defineCommand({id:'paths',program:node,args:['-e','process.stdout.write("ok")',''],inputs:[{name:'target',at:2,path:true}],cost_micro:100,micro_per_kib:0,max_output_bytes:4096,timeout_ms:5000})
 ];
}

function fixture(t,o={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-execution-'));
 const root=join(dir,'root');mkdirSync(root,{mode:0o700});
 const authority=createPrincipalAuthority({key});
 const ledger=o.ledger?openCostLedger(join(dir,'ledger.sqlite')):null;
 const audit=o.audit?openAuditChain(join(dir,'audit.sqlite'),{key}):null;
 const runtime=createExecutionRuntime({mode:'local-rehearsal',authority,commands:o.commands??commands(),root,...o,audit,ledger});
 t.after(()=>{runtime.close();ledger?.close();audit?.close();authority.close();rmSync(dir,{recursive:true,force:true});});
 const token=authority.issue({sub:'alice',tenant:'acme',role:'manager',ttlMs:60000}).token;
 return {dir,root,runtime,token,authority,ledger,audit,other:authority.issue({sub:'alice',tenant:'other',role:'manager',ttlMs:60000}).token};
}

test('the runtime is locked unless the operator opens it',()=>{
 assert.throws(()=>createExecutionRuntime({authority:createPrincipalAuthority({key}),commands:commands(),root:'/tmp'}),/EXECUTION_RUNTIME_LOCKED/);
});
test('the runtime refuses to exist without an identity plane',()=>{
 assert.throws(()=>createExecutionRuntime({mode:'local-rehearsal',commands:commands(),root:'/tmp'}),/EXECUTION_IDENTITY_REQUIRED/);
});
test('a program that does not exist is refused at registration',t=>{
 const f=fixture(t);
 const bad=defineCommand({id:'missing',program:'eternyx-no-such-program',args:[],cost_micro:0,micro_per_kib:0,max_output_bytes:4096,timeout_ms:1000});
 assert.throws(()=>createExecutionRuntime({mode:'local-rehearsal',authority:f.authority,commands:[bad],root:f.root}),/EXECUTION_PROGRAM_DENIED/);
});
test('a manager can run a reviewed command and receives a verifiable receipt',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'hello world'}});
 assert.equal(prepared.state,'awaiting_review');
 assert.equal(prepared.reviewHash.length,64);
 const done=await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 assert.equal(done.state,'completed');
 assert.equal(done.receipt.stdout,'hello world');
 assert.equal(done.receipt.exitCode,0);
 assert.equal(done.receipt.failed,false);
 assert.equal(done.receipt.externalActions,true);
 assert.ok(done.receipt.costUsd>0);
 assert.equal(f.runtime.verify({token:f.token,id:prepared.id,receipt:done.receipt}),true);
});
test('a tampered receipt does not verify',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'abc'}});
 const done=await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 const forged={...done.receipt,stdout:'definitely not what ran'};
 assert.equal(f.runtime.verify({token:f.token,id:prepared.id,receipt:forged}),false);
});
test('a command outside the contract is refused',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract({authorized_tools:['shell.echo']}),commandId:'exit7'}),/TOOL_NOT_AUTHORIZED/);
});
test('an unknown command is refused',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract(),commandId:'nope'}),/EXECUTION_COMMAND_DENIED/);
});
test('a principal without the shell capability is refused',t=>{
 const f=fixture(t);
 const operator=f.authority.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:60000}).token;
 assert.throws(()=>f.runtime.prepare({token:operator,contract:contract(),commandId:'echo',inputs:{value:'x'}}),/CAPABILITY_DENIED/);
});
test('a mission owned by somebody else is refused',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract({owner_id:'bob'}),commandId:'echo',inputs:{value:'x'}}),/OWNER_MISMATCH/);
});
test('an autonomy level below the operator floor is refused',t=>{
 const f=fixture(t);
 const observer=f.authority.issue({sub:'alice',tenant:'acme',role:'observer',ttlMs:60000}).token;
 assert.throws(()=>f.runtime.prepare({token:observer,contract:contract({autonomy_level:0}),commandId:'echo',inputs:{value:'x'}}),/AUTONOMY_DENIED|CAPABILITY_DENIED/);
});
test('a delegated contract may not drive the local shell',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract({autonomy_level:3,execution_mode:'delegated'}),commandId:'echo',inputs:{value:'x'}}),/EXECUTION_MODE_DENIED/);
});
test('a confirmation that does not match the reviewed hash is refused',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'x'}});
 await assert.rejects(()=>f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE wrong'}),/EXECUTION_APPROVAL_REQUIRED/);
 await assert.rejects(()=>f.runtime.execute({token:f.token,id:prepared.id,reviewHash:'f'.repeat(64),confirmation:'APPROVE '+'f'.repeat(64)}),/EXECUTION_APPROVAL_REQUIRED/);
});
test('a prepared command cannot be executed twice',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'x'}});
 await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 await assert.rejects(()=>f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash}),/EXECUTION_RUN_INACTIVE/);
});
test('another tenant cannot see or run the command',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'x'}});
 assert.throws(()=>f.runtime.inspect({token:f.other,id:prepared.id}),/EXECUTION_RUN_DENIED/);
 await assert.rejects(()=>f.runtime.execute({token:f.other,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash}),/EXECUTION_RUN_DENIED/);
});
test('a value that breaks the declared pattern is refused',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'not allowed; rm -rf /'}}),/EXECUTION_INPUT_DENIED/);
});
test('an unknown input name is refused',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'ok',other:'x'}}),/EXECUTION_INPUT_DENIED/);
});
test('a control character in a value is refused',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'a\u0000b'}}),/EXECUTION_INPUT_DENIED/);
});
test('a path input that leaves the sandbox is refused',t=>{
 const f=fixture(t);
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract(),commandId:'paths',inputs:{target:'../escape'}}),/EXECUTION_PATH_DENIED/);
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract(),commandId:'paths',inputs:{target:'/etc/passwd'}}),/EXECUTION_PATH_DENIED/);
});
test('the operator environment is not inherited by the command',async t=>{
 process.env.ETERNYX_EXECUTION_SECRET='must-not-leak';
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'env'});
 const done=await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 delete process.env.ETERNYX_EXECUTION_SECRET;
 assert.ok(!done.receipt.stdout.includes('must-not-leak'));
 assert.ok(!done.receipt.stdout.includes('ETERNYX_EXECUTION_SECRET'));
});
test('shell metacharacters in a value are never interpreted',async t=>{
 const f=fixture(t);
 const spec=defineCommand({id:'raw',program:node,args:['-e','process.stdout.write(String(process.argv[1]??""))',''],inputs:[{name:'value',at:2,pattern:'^[ -~]{1,64}$'}],cost_micro:0,micro_per_kib:0,max_output_bytes:4096,timeout_ms:5000});
 const runtime=createExecutionRuntime({mode:'local-rehearsal',authority:f.authority,commands:[spec],root:f.root});
 t.after(()=>runtime.close());
 const token=f.authority.issue({sub:'alice',tenant:'acme',role:'manager',ttlMs:60000}).token;
 const prepared=runtime.prepare({token,contract:contract({authorized_tools:['shell.raw']}),commandId:'raw',inputs:{value:'; touch pwned.txt'}});
 const done=await runtime.execute({token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 assert.equal(done.receipt.stdout,'; touch pwned.txt');
 assert.equal(existsSync(join(f.root,'pwned.txt')),false);
});
test('a command that exceeds its time limit is terminated and reported',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'slow'});
 const done=await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 assert.equal(done.state,'failed');
 assert.equal(done.receipt.error,'EXECUTION_TIMEOUT');
 assert.equal(done.receipt.timedOut,true);
});
test('a command that floods its output is stopped at the byte limit',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'flood'});
 const done=await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 assert.equal(done.state,'failed');
 assert.equal(done.receipt.error,'EXECUTION_OUTPUT_LIMIT');
 assert.equal(done.receipt.truncated,true);
 assert.ok(done.receipt.stdoutBytes<=1024);
});
test('a running command can be cancelled and is terminated',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'slow'});
 const pending=f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 await new Promise(r=>setTimeout(r,60));
 f.runtime.cancel({token:f.token,id:prepared.id});
 const done=await pending;
 assert.equal(done.state,'cancelled');
 assert.equal(done.receipt.cancelled,true);
});
test('a command whose bound exceeds the mission ceiling is refused before it runs',t=>{
 const f=fixture(t);
 const c=contract({constraints:{maximum_cost_usd:0.0000001,maximum_parallel_workers:1,production_access:false,external_transactions:false}});
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:c,commandId:'echo',inputs:{value:'x'}}),/COST_LIMIT_EXCEEDED/);
});
test('the ledger holds the reservation before the command runs and the charge after it',async t=>{
 const f=fixture(t,{ledger:true});
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'x'}});
 const scope={actor:'alice',tenant:'acme'};
 assert.equal(f.ledger.state(scope,uuid),null);
 const done=await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 const state=f.ledger.state(scope,uuid);
 // The mission keeps the unspent part of its reservation committed, so the
 // committed total is unchanged by the charge and only the spent part moves.
 assert.equal(state.settledMicro+state.reservedMicro,prepared.costBoundUsd*1000000);
 assert.equal(state.settledMicro,done.receipt.costUsd*1000000);
 const kinds=f.ledger.charges(scope,uuid).map(c=>c.kind);
 assert.ok(kinds.includes('reserved'));
 assert.ok(kinds.includes('settled'));
});
test('finishing a mission releases the unspent reservation',async t=>{
 const f=fixture(t,{ledger:true});
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'x'}});
 await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 f.runtime.finish({token:f.token,contract:contract()});
 const scope={actor:'alice',tenant:'acme'};
 assert.equal(f.ledger.state(scope,uuid).reservedMicro,0);
 assert.ok(f.ledger.charges(scope,uuid).some(c=>c.kind==='released'));
});
test('a command that overruns its reservation cannot be charged beyond it',async t=>{
 const f=fixture(t,{ledger:true});
 // The bound is committed before the process starts, so the charge can never
 // exceed what was committed for this mission.
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'flood'});
 await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 const scope={actor:'alice',tenant:'acme'};
 const state=f.ledger.state(scope,uuid);
 assert.ok(state.settledMicro<=prepared.costBoundUsd*1000000);
});
test('the audit chain records the request and the outcome',async t=>{
 const f=fixture(t,{audit:true});
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'x'}});
 await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 const events=f.audit.entries({actor:'alice',tenant:'acme'}).map(e=>e.event);
 assert.ok(events.includes('execution.requested'));
 assert.ok(events.includes('execution.completed'));
 assert.equal(f.audit.verify().valid,true);
});
test('a replaced sandbox root is refused',async t=>{
 const f=fixture(t);
 rmSync(f.root,{recursive:true,force:true});
 writeFileSync(f.root,'not a directory');
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'x'}}),/EXECUTION_ROOT_CHANGED/);
});
test('the reviewed manifest is what the operator confirms',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'reviewed'}});
 const view=f.runtime.inspect({token:f.token,id:prepared.id});
 assert.equal(view.manifest.commandId,'echo');
 assert.deepEqual(view.manifest.args.at(-1),'reviewed');
 assert.equal(view.manifest.tool,'shell.echo');
 assert.equal(view.manifest.scope.actor,'alice');
 assert.equal(view.state,'awaiting_review');
});
test('the catalog exposes the cost model and never the arguments',async t=>{
 const f=fixture(t);
 const catalog=f.runtime.catalog();
 const echo=catalog.find(c=>c.id==='echo');
 assert.equal(echo.tool,'shell.echo');
 assert.equal(echo.costMicro,100);
 assert.equal(echo.args,undefined);
});
test('a forking child is terminated with its process group',async t=>{
 const f=fixture(t);
 const marker=join(f.root,'grandchild.pid');
 const spec=defineCommand({id:'forker',program:node,args:['-e','const {spawn}=require("node:child_process");const fs=require("node:fs");const c=spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{stdio:"ignore"});fs.writeFileSync(process.argv[1],String(c.pid));setTimeout(()=>{},60000)',''],inputs:[{name:'marker',at:2,pattern:'^[A-Za-z0-9_.-]{1,64}$',path:true}],cost_micro:0,micro_per_kib:0,max_output_bytes:4096,timeout_ms:300});
 const runtime=createExecutionRuntime({mode:'local-rehearsal',authority:f.authority,commands:[spec],root:f.root});
 t.after(()=>runtime.close());
 const token=f.authority.issue({sub:'alice',tenant:'acme',role:'manager',ttlMs:60000}).token;
 const prepared=runtime.prepare({token,contract:contract({authorized_tools:['shell.forker']}),commandId:'forker',inputs:{marker:'grandchild.pid'}});
 const done=await runtime.execute({token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 assert.equal(done.state,'failed');
 assert.equal(done.receipt.error,'EXECUTION_TIMEOUT');
 // The group must be killed, not merely have its direct child's pipes closed.
 assert.equal(done.receipt.signal,'SIGKILL');
 const pid=Number(readFileSync(marker,'utf8').trim());
 assert.ok(Number.isSafeInteger(pid)&&pid>1,'invalid grandchild PID');
 // Linux may retain a terminated orphan as a zombie until its adopter reaps
 // it. kill(pid,0) still succeeds for a zombie, so it is not a liveness test.
 // Accept only a missing or kernel-confirmed dead process; never accept a
 // living, stopped, inaccessible or unknown process as terminated.
 function observe(){
  if(process.platform==='linux'){
   try{
    const stat=readFileSync('/proc/'+pid+'/stat','utf8');
    const state=stat.slice(stat.lastIndexOf(')')+2).split(' ')[0];
    return {terminated:state==='Z'||state==='X',state};
   }catch(e){if(e.code==='ENOENT'||e.code==='ESRCH')return {terminated:true,state:'gone'};throw e}
  }
  try{process.kill(pid,0);return {terminated:false,state:'present'}}
  catch(e){if(e.code==='ESRCH')return {terminated:true,state:'gone'};throw e}
 }
 // SIGKILL delivery to other group members can race the direct child's close
 // event. Bound the observation window; do not send any extra signals.
 const deadline=performance.now()+1000;
 let observation=observe();
 while(!observation.terminated&&performance.now()<deadline){
  await new Promise(resolve=>setTimeout(resolve,20));
  observation=observe();
 }
 assert.equal(observation.terminated,true,'the grandchild process survived the timeout: '+observation.state);
});
test('a non-zero exit code is reported without being treated as a runtime failure',async t=>{
 const f=fixture(t);
 const prepared=f.runtime.prepare({token:f.token,contract:contract(),commandId:'exit7'});
 const done=await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 assert.equal(done.state,'completed');
 assert.equal(done.receipt.exitCode,7);
 assert.equal(done.receipt.failed,false);
});
test('the runtime refuses to run once it is closed',async t=>{
 const f=fixture(t);
 f.runtime.close();
 assert.throws(()=>f.runtime.prepare({token:f.token,contract:contract(),commandId:'echo',inputs:{value:'x'}}),/EXECUTION_RUNTIME_CLOSED/);
});

// The operating-system sandbox, inside the runtime.
//
// The runtime's own guarantees are about records: what was reviewed, what
// ran, what it cost. The sandbox is about the kernel: what the running
// program could see and do. Both have to hold at once, and these tests hold
// them at once.

const sandboxCommand=defineCommand({id:'probe',program:'/bin/sh',args:['-c','ls /proc | grep -c "^[0-9]"'],cost_micro:0,micro_per_kib:0,max_output_bytes:4096,timeout_ms:5000});
const sandboxContract=contract({authorized_tools:['shell.probe']});
// A host that forbids the namespaces cannot confine a program, so the
// sandbox refuses it and these tests are skipped rather than passed.
const sandboxProbe=probeOsSandbox();
const sandboxOpts={skip:sandboxProbe.supported?false:'the operating-system sandbox requires a host that permits user namespaces'};

test('a runtime without a sandbox keeps its existing behaviour',async t=>{
 const f=fixture(t,{commands:[sandboxCommand]});
 const prepared=f.runtime.prepare({token:f.token,contract:sandboxContract,commandId:'probe'});
 assert.equal(prepared.state,'awaiting_review');
 const done=await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 assert.equal(done.state,'completed');
 assert.equal(done.receipt.exitCode,0);
});

test('a runtime with a sandbox spawns through the confinement',sandboxOpts,async t=>{
 const sandbox=createOsSandbox({mode:'linux-isolated'});
 const f=fixture(t,{commands:[sandboxCommand],sandbox});
 const prepared=f.runtime.prepare({token:f.token,contract:sandboxContract,commandId:'probe'});
 const done=await f.runtime.execute({token:f.token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
 assert.equal(done.state,'completed');
 assert.equal(done.receipt.exitCode,0);
 const inside=Number(done.receipt.stdout.trim());
 assert.ok(inside>=1&&inside<=16,'the program did not see a confined process list: '+inside);
});

test('the reviewed hash commits to the confinement and not only to the command',sandboxOpts,async t=>{
 const plain=fixture(t,{commands:[sandboxCommand]});
 const confined=fixture(t,{commands:[sandboxCommand],sandbox:createOsSandbox({mode:'linux-isolated'})});
 const a=plain.runtime.prepare({token:plain.token,contract:sandboxContract,commandId:'probe'});
 const b=confined.runtime.prepare({token:confined.token,contract:sandboxContract,commandId:'probe'});
 assert.notEqual(a.reviewHash,b.reviewHash);
});

test('a different confinement produces a different reviewed hash',sandboxOpts,async t=>{
 const first=createOsSandbox({mode:'linux-isolated',limits:{cpuSeconds:5}});
 const second=createOsSandbox({mode:'linux-isolated',limits:{cpuSeconds:9}});
 const a=fixture(t,{commands:[sandboxCommand],sandbox:first});
 const b=fixture(t,{commands:[sandboxCommand],sandbox:second});
 const ra=a.runtime.prepare({token:a.token,contract:sandboxContract,commandId:'probe'});
 const rb=b.runtime.prepare({token:b.token,contract:sandboxContract,commandId:'probe'});
 assert.notEqual(ra.reviewHash,rb.reviewHash);
});

test('the reviewed manifest carries the confinement declaration',sandboxOpts,async t=>{
 const sandbox=createOsSandbox({mode:'linux-isolated'});
 const f=fixture(t,{commands:[sandboxCommand],sandbox});
 const prepared=f.runtime.prepare({token:f.token,contract:sandboxContract,commandId:'probe'});
 const inspected=f.runtime.inspect({token:f.token,id:prepared.id});
 assert.equal(inspected.manifest.confinement.schema,OS_SANDBOX_SCHEMA);
 assert.deepEqual(inspected.manifest.confinement.namespaces,[...OS_SANDBOX_NAMESPACES]);
 assert.equal(inspected.manifest.confinement.network,'none');
});

test('a runtime with a malformed sandbox is refused',t=>{
 const f=fixture(t);
 assert.throws(()=>createExecutionRuntime({mode:'local-rehearsal',authority:f.authority,commands:commands(),root:f.root,sandbox:{launcher:'nope'}}),/INVALID_EXECUTION_CONFIG/);
});
