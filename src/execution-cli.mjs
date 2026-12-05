import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createGovernedRuntime} from './governed-runtime.mjs';
import {defineCommand} from './execution-runtime.mjs';

// Demonstrates the governed local execution path end to end: a signed
// principal, a mission contract, a reviewed command, a bounded process, a
// charged cost and an audit trail that verifies afterwards.
const dir=mkdtempSync(join(tmpdir(),'eternyx-execution-cli-'));
const root=join(dir,'sandbox');mkdirSync(root,{mode:0o700});
writeFileSync(join(root,'notes.txt'),'alpha\nbeta\n');
const key=randomBytes(32);
const commands=[
 defineCommand({id:'list',program:process.execPath,args:['-e','const fs=require("node:fs");process.stdout.write(fs.readdirSync(process.cwd()).sort().join("\\n"))'],cost_micro:100,micro_per_kib:20,max_output_bytes:8192,timeout_ms:5000}),
 defineCommand({id:'count',program:process.execPath,args:['-e','const fs=require("node:fs");process.stdout.write(String(fs.readFileSync(process.argv[1],"utf8").split("\\n").filter(Boolean).length))',''],inputs:[{name:'file',at:2,pattern:'^[A-Za-z0-9_.-]{1,64}$',path:true}],cost_micro:150,micro_per_kib:20,max_output_bytes:8192,timeout_ms:5000}),
 defineCommand({id:'version',program:process.execPath,args:['--version'],cost_micro:50,micro_per_kib:0,max_output_bytes:8192,timeout_ms:5000})
];
const governed=createGovernedRuntime({key,ledgerPath:join(dir,'ledger.sqlite'),auditPath:join(dir,'audit.sqlite'),commands,root});
const contract={mission_id:'33333333-4444-4555-8666-777777777777',objective:'Inspect the sandbox',owner_id:'operator',autonomy_level:2,execution_mode:'bounded',authorized_tools:['shell.list','shell.count','shell.version'],authorized_resources:['local-compute'],constraints:{maximum_cost_usd:0.01,maximum_parallel_workers:1,production_access:false,external_transactions:false},approval_required:true,verification_required:true,checkpointing_enabled:false,status:'planned'};
try{
 const token=governed.issue({sub:'operator',tenant:'local',role:'manager',ttlMs:60000}).token;
 const principal=governed.principal(token);
 console.log(JSON.stringify({event:'principal',subject:principal.subject,role:principal.role,level:principal.level,capabilities:principal.capabilities}));
 const catalog=governed.execution.catalog();
 console.log(JSON.stringify({event:'catalog',commands:catalog.map(c=>c.tool)}));
 const results=[];
 for(const [commandId,inputs] of [['list',undefined],['count',{file:'notes.txt'}],['version',undefined]]){
  const prepared=governed.execution.prepare({token,contract,commandId,inputs});
  console.log(JSON.stringify({event:'prepared',commandId,reviewHash:prepared.reviewHash,costBoundUsd:prepared.costBoundUsd}));
  const done=await governed.execution.execute({token,id:prepared.id,reviewHash:prepared.reviewHash,confirmation:'APPROVE '+prepared.reviewHash});
  console.log(JSON.stringify({event:'completed',commandId,state:done.state,exitCode:done.receipt.exitCode,stdout:done.receipt.stdout,costUsd:done.receipt.costUsd,verified:governed.execution.verify({token,id:prepared.id,receipt:done.receipt})}));
  results.push(done);
 }
 governed.execution.finish({token,contract});
 const state=governed.auditState();
 const entries=governed.auditEntries({actor:'operator',tenant:'local'}).map(e=>e.event);
 console.log(JSON.stringify({event:'audit',valid:state.valid,entries,chain:state.entries}));
 const denied=(()=>{try{governed.execution.prepare({token,contract,commandId:'count',inputs:{file:'..'}});}catch(e){return e.message;}return null;})();
 console.log(JSON.stringify({event:'summary',commandsRun:results.length,auditValid:state.valid,denialObserved:denied}));
}finally{
 governed.close();
 rmSync(dir,{recursive:true,force:true});
}
