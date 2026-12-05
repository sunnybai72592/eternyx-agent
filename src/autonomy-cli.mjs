import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createGovernedRuntime} from './governed-runtime.mjs';

// Local rehearsal of L3 delegation. The principal key is ephemeral and the
// worker threads run only the reviewed deterministic tools: no model, no
// network, no filesystem and no credential is involved.
const key=randomBytes(32);
const dir=mkdtempSync(join(tmpdir(),'eternyx-autonomy-'));
const contract={
 mission_id:'22222222-3333-4444-8555-666666666666',
 objective:'Delegate reconciliation to bounded workers',
 owner_id:'local-operator',
 autonomy_level:3,
 execution_mode:'preauthorized',
 authorized_tools:['math.sum'],
 authorized_resources:['local-compute'],
 constraints:{maximum_cost_usd:1,maximum_parallel_workers:4,production_access:false,external_transactions:false},
 approval_required:false,
 verification_required:true,
 checkpointing_enabled:false,
 status:'approved'
};
const plan=[
 {id:'part-a',objective:'Sum the first group',tasks:[{id:'a1',tool:'math.sum',input:{values:[1,2,3]}}]},
 {id:'part-b',objective:'Sum the second group',tasks:[{id:'b1',tool:'math.sum',input:{values:[10,20]}}]},
 {id:'part-c',objective:'Sum the third group',tasks:[{id:'c1',tool:'math.sum',input:{values:[5]}}]}
];
try{
 const runtime=createGovernedRuntime({key,ledgerPath:join(dir,'ledger.sqlite'),auditPath:join(dir,'audit.sqlite')});
 const issued=runtime.issue({sub:'local-operator',tenant:'local',role:'manager',ttlMs:60000});
 const submitted=runtime.autonomy.submit(issued.token,contract,plan);
 runtime.autonomy.approve(issued.token,submitted.id,submitted.reviewHash);
 const run=await runtime.autonomy.execute(issued.token,submitted.id,submitted.reviewHash);
 const audit=runtime.auditState();
 const events=runtime.auditEntries({actor:'local-operator',tenant:'local'}).map(e=>e.event);
 console.log(JSON.stringify({
  state:run.state,
  delegation:{id:submitted.id,parts:submitted.parts.length,parallel:run.parallel},
  results:run.parts.map(p=>({id:p.id,state:p.state,receipts:p.receipts.map(r=>({taskId:r.taskId,tool:r.tool,status:r.status}))})),
  audit:{valid:audit.valid,entries:audit.entries,events},
  note:'Rehearsal only. The principal key was ephemeral, the workers ran deterministic local tools, and no model, network or credential was involved.'
 },null,2));
 runtime.close();
}catch(e){
 console.error(JSON.stringify({state:'failed',error:e instanceof Error?e.message:'UNKNOWN_ERROR'}));
 process.exitCode=1;
}finally{
 rmSync(dir,{recursive:true,force:true});
}
