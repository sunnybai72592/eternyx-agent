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
 if(mode!=='--local-model-review'||extra.length||!model||!db||!isAbsolute(db)||!eventId||!file)throw Error('USAGE');
 if(!process.stdin.isTTY||!process.stderr.isTTY)throw Error('INTERACTIVE_APPROVAL_REQUIRED');
 const objective=readObjective(file);
 const adapter=createOllamaAdapter({enabled:true,model});
 const router=createModelRouter({mode:'local-rehearsal',providers:[{id:'local-ollama',adapter,maxActive:1}],routes:{planning:'local-ollama'},maxCalls:1,maxActive:1});
 const planner=createModelDataflowPlanner({mode:'local-rehearsal',router,providerLabel:'local-ollama',maxAttempts:1});
 const rl=createInterface({input:process.stdin,output:process.stderr,terminal:true});
 try{
  process.stderr.write('Review objective before sending it to the configured loopback model:\n'+terminalJson({model,objective})+'\n');
  const consent=await rl.question('Type SEND_OBJECTIVE_TO_LOCAL_MODEL: ');
  if(consent!=='SEND_OBJECTIVE_TO_LOCAL_MODEL')throw Error('CONSENT_REQUIRED');
  const p=await planner.propose({eventId,objective,consent});
  if(p.state==='unsupported'){console.log(terminalJson(p));return;}
  const command='RETAIN '+p.proposalHash;
  process.stderr.write('Review the model proposal. It may be semantically wrong. Retention does not authorize execution.\n'+terminalJson(p.manifest)+'\nType exactly: '+command+'\n');
  const confirmation=await rl.question('Retention confirmation: ');
  if(confirmation!==command){planner.cancel(eventId);throw Error('RETENTION_DECLINED');}
  const retained=planner.retain({eventId,proposalHash:p.proposalHash,confirmation},()=>openDurableDataflow(db,{mode:'local-rehearsal',scope:durableOperatorScope}));
  console.log(terminalJson({state:retained.state,eventId,proposalHash:p.proposalHash,retainedReview:retained.retainedReview,executed:false}));
 }finally{rl.close();planner.close();router.close();}
}
try{await main();}catch(e){
 const code=typeof e?.message==='string'&&/^[A-Z_]{1,80}$/.test(e.message)?e.message:'OPERATION_REFUSED';
 console.error('Model dataflow: '+code);process.exitCode=1;
}
