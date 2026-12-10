import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {isAbsolute} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {createOllamaAdapter} from './ollama.mjs';
import {createModelRouter} from './model-router.mjs';
import {createModelDataflowPlanner} from './model-dataflow-planner.mjs';
import {openDurableDataflow} from './durable-dataflow.mjs';
import {durableOperatorScope} from './durable-dataflow-operator.mjs';
import {terminalJson} from './native-dataflow-operator.mjs';

function readObjective(path){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0));
 try{
  if(!fstatSync(fd).isFile())throw Error('INVALID_FILE');
  const bytes=Buffer.alloc(2001);let offset=0;
  while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,null);if(!n)break;offset+=n;}
  if(offset>2000)throw Error('OBJECTIVE_TOO_LARGE');
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset));
 }finally{closeSync(fd);}
}
async function main(){
 const [mode,model,db,eventId,file,...extra]=process.argv.slice(2);
 if(!['--local-model-review','--local-model-revise','--local-model-compare'].includes(mode)||extra.length||!model||!db||!isAbsolute(db)||!eventId||!file)throw Error('USAGE');
 if(!process.stdin.isTTY||!process.stderr.isTTY)throw Error('INTERACTIVE_APPROVAL_REQUIRED');
 const objective=readObjective(file),revisionMode=mode==='--local-model-revise',comparisonMode=mode==='--local-model-compare';
 const adapter=createOllamaAdapter({enabled:true,model});
 const router=createModelRouter({mode:'local-rehearsal',providers:[{id:'local-ollama',adapter,maxActive:1}],routes:{planning:'local-ollama'},maxCalls:revisionMode||comparisonMode?2:1,maxActive:1});
 const planner=createModelDataflowPlanner({mode:'local-rehearsal',router,providerLabel:'local-ollama',maxAttempts:revisionMode||comparisonMode?2:1});
 const rl=createInterface({input:process.stdin,output:process.stderr,terminal:true});
 try{
  process.stderr.write('Review objective before sending it to the configured loopback model:\n'+terminalJson({model,objective})+'\n');
  const consent=await rl.question('Type SEND_OBJECTIVE_TO_LOCAL_MODEL: ');
  if(consent!=='SEND_OBJECTIVE_TO_LOCAL_MODEL')throw Error('CONSENT_REQUIRED');
  let p=await planner.propose({eventId,objective,consent});
  if(p.state==='unsupported'){console.log(terminalJson(p));return;}
  if(revisionMode){
   process.stderr.write('Review the initial proposal and dependency analysis. Revision withdraws this proposal even if the new attempt fails.\n'+terminalJson(p.manifest)+'\n');
   const feedback=await rl.question('Revision feedback (sent to the same local model): ');
   const revisedEventId='revision-'+p.proposalHash.slice(0,32);
   const revisionCommand='REVISE '+p.proposalHash;
   process.stderr.write(terminalJson({objective,feedback,revisedEventId})+'\nType exactly: '+revisionCommand+'\n');
   const confirmation=await rl.question('Revision confirmation: ');
   if(confirmation!==revisionCommand){planner.cancel(eventId);throw Error('REVISION_DECLINED');}
   p=await planner.revise({eventId:revisedEventId,previousEventId:eventId,proposalHash:p.proposalHash,feedback,confirmation});
   if(p.state==='unsupported'){console.log(terminalJson(p));return;}
  }
  if(comparisonMode){
   const original=p,alternativeId='alternative-'+p.proposalHash.slice(0,32);
   const command='ALTERNATIVE '+p.proposalHash;
   process.stderr.write('Review original proposal before sending it to the same local model for an alternative:\n'+terminalJson(p.manifest)+'\nType exactly: '+command+'\n');
   const consent=await rl.question('Alternative confirmation: ');
   if(consent!==command){planner.cancel(eventId);throw Error('ALTERNATIVE_DECLINED');}
   const alternative=await planner.proposeAlternative({eventId:alternativeId,previousEventId:eventId,proposalHash:p.proposalHash,confirmation:consent});
   if(alternative.state==='unsupported'){console.log(terminalJson(alternative));return;}
   const comparison=planner.compare(eventId,alternativeId);
   process.stderr.write('Structural comparison only; semantic equivalence is NOT established. Review both full plans.\n'+terminalJson({original:original.manifest,alternative:alternative.manifest,comparison})+'\n');
   const selectedEventId=await rl.question('Enter selected event ID: ');
   if(![eventId,alternativeId].includes(selectedEventId))throw Error('SELECTION_DECLINED');
   const selectionCommand='SELECT '+selectedEventId+' '+comparison.comparisonHash;
   process.stderr.write('Type exactly: '+selectionCommand+'\n');
   const confirmation=await rl.question('Selection confirmation: ');
   p=planner.select({originalEventId:eventId,alternativeEventId:alternativeId,selectedEventId,comparisonHash:comparison.comparisonHash,confirmation});
  }
  const retainedEventId=p.manifest.eventId;
  const command='RETAIN '+p.proposalHash;
  process.stderr.write('Review the model proposal. It may be semantically wrong. Retention does not authorize execution.\n'+terminalJson(p.manifest)+'\nType exactly: '+command+'\n');
  const confirmation=await rl.question('Retention confirmation: ');
  if(confirmation!==command){planner.cancel(retainedEventId);throw Error('RETENTION_DECLINED');}
  const retained=planner.retain({eventId:retainedEventId,proposalHash:p.proposalHash,confirmation},()=>openDurableDataflow(db,{mode:'local-rehearsal',scope:durableOperatorScope}));
  console.log(terminalJson({state:retained.state,eventId:retainedEventId,proposalHash:p.proposalHash,retainedReview:retained.retainedReview,executed:false}));
 }finally{rl.close();planner.close();router.close();}
}
try{await main();}catch(e){
 const code=typeof e?.message==='string'&&/^[A-Z_]{1,80}$/.test(e.message)?e.message:'OPERATION_REFUSED';
 console.error('Model dataflow: '+code);process.exitCode=1;
}
