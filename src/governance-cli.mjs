import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createGovernedRuntime} from './governed-runtime.mjs';

// Local rehearsal of the governance plane. The principal key is generated in
// this process and discarded with it, so nothing here can be replayed later
// and no credential is ever written to disk or shown to the operator.
const key=randomBytes(32);
const dir=mkdtempSync(join(tmpdir(),'eternyx-governance-'));
const contract={
 mission_id:'11111111-2222-4333-8444-555555555555',
 objective:'Reconcile the declared totals against the reviewed inputs',
 owner_id:'local-operator',
 autonomy_level:2,
 execution_mode:'bounded',
 authorized_tools:['math.sum','data.columnTotals'],
 authorized_resources:['local-compute'],
 constraints:{maximum_cost_usd:1,maximum_parallel_workers:1,production_access:false,external_transactions:false},
 approval_required:true,
 verification_required:true,
 checkpointing_enabled:false,
 status:'planned'
};
const mission={
 objective:'Reconcile totals',
 tasks:[
  {id:'a',tool:'math.sum',input:{values:[1,2,3]}},
  {id:'b',tool:'data.columnTotals',input:{rows:[[1,2],[3,4]]}}
 ]
};
try{
 const runtime=createGovernedRuntime({key,ledgerPath:join(dir,'ledger.sqlite'),auditPath:join(dir,'audit.sqlite')});
 const issued=runtime.issue({sub:'local-operator',tenant:'local',role:'operator',ttlMs:60000});
 const authorization=runtime.authorize(issued.token,contract);
 const result=runtime.execute(issued.token,contract,mission);
 const audit=runtime.auditState();
 const entries=runtime.auditEntries({actor:'local-operator',tenant:'local'});
 console.log(JSON.stringify({
  state:'completed',
  principal:{subject:authorization.principal.subject,tenant:authorization.principal.tenant,role:authorization.principal.role,level:authorization.principal.level},
  authorization:{grantId:authorization.grantId,approvalRequired:authorization.approvalRequired,maximumCostUsd:authorization.maximumCostUsd,scope:authorization.scope},
  execution:{missionId:result.missionId,status:result.status,costUsd:result.costUsd,receipts:result.receipts.map(r=>({taskId:r.taskId,tool:r.tool,status:r.status,outputHash:r.outputHash}))},
  audit:{valid:audit.valid,entries:audit.entries,events:entries.map(e=>e.event)},
  note:'Rehearsal only. The principal key was ephemeral and no remote service, hosted model or external action was contacted.'
 },null,2));
 runtime.close();
}catch(e){
 console.error(JSON.stringify({state:'failed',error:e instanceof Error?e.message:'UNKNOWN_ERROR'}));
 process.exitCode=1;
}finally{
 rmSync(dir,{recursive:true,force:true});
}
