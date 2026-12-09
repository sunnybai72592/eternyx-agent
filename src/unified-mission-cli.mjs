import {constants,openSync,closeSync,fstatSync,readSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {openUnifiedMissionQueue} from './durable-dataflow.mjs';
const scope={actor:'local-operator',tenant:'local-unified'};
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const say=v=>console.log(JSON.stringify(v).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu,c=>c.split('').map(x=>'\\u'+x.charCodeAt(0).toString(16).padStart(4,'0')).join('')));
const brief=r=>({eventId:r.eventId,state:r.state,kind:r.manifest.dataflow.schema==='eternyx-conditional-v1'?'conditional':'native',verifiedTasks:r.result?.dataflowResult.verifiedCount??r.result?.dataflowResult.tasks.length??0,skippedTasks:r.result?.dataflowResult.skippedCount??0,resultHash:r.result?.resultHash??null});
const usage='node src/unified-mission-cli.mjs submit <plan.json> | inspect <event> | list | status | telemetry | leases | schedule <policy.json> | dispatch <policy.json> | adaptive <policy.json> | dispatch-adaptive <policy.json> | approve <event> | cancel <event> | stop <event> | recover <event> | run --once | run --watch';
function read(path){
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const s=fstatSync(fd);if(!s.isFile()||s.size>65536)throw Error('DATAFLOW_REQUEST_LIMIT');
  const buf=Buffer.alloc(65537);let n=0;
  while(n<buf.length){const k=readSync(fd,buf,n,buf.length-n,null);if(!k)break;n+=k;}
  if(n>65536)throw Error('DATAFLOW_REQUEST_LIMIT');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,n)));
 }finally{closeSync(fd);}
}
async function confirm(expected){
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('DATAFLOW_INTERACTIVE_REQUIRED');
 const rl=createInterface({input:process.stdin,output:process.stdout});
 try{const answer=await rl.question('Review the exact record. Type '+expected+': ');if(answer!==expected)throw Error('DATAFLOW_CONFIRMATION_DENIED');return answer;}
 finally{rl.close();}
}
async function worker(q,watch){
 const run=()=>q.dispatchNext('DISPATCH_NEXT_APPROVED');
 if(!watch){const r=await run();say(r?brief(r):{state:'idle'});return;}
 let stopped=false;const wake=new AbortController(),halt=()=>{stopped=true;wake.abort();};
 process.on('SIGINT',halt);process.on('SIGTERM',halt);
 try{
  say({state:'watching',externalActions:false});
  while(!stopped){
   const r=await run();if(r)say(brief(r));
   if(!r&&!stopped)try{await delay(1000,undefined,{signal:wake.signal});}catch(e){if(e.name!=='AbortError')throw e;}
  }
  say({state:'stopped'});
 }finally{process.off('SIGINT',halt);process.off('SIGTERM',halt);}
}
async function main([command,arg,...extra]){
 if((!command||command==='--help')&&arg===undefined){console.log(usage);return;}
 if(extra.length||!['submit','inspect','list','status','telemetry','leases','schedule','dispatch','adaptive','dispatch-adaptive','approve','cancel','stop','recover','run'].includes(command)||
 (['inspect','approve','cancel','stop','recover'].includes(command)&&!label(arg))||(['submit','schedule','dispatch','adaptive','dispatch-adaptive'].includes(command)&&!arg)||(['list','status','telemetry','leases'].includes(command)&&arg!==undefined)||(command==='run'&&!['--once','--watch'].includes(arg)))throw Error('DATAFLOW_INVALID_COMMAND');
 if(['approve','cancel','stop','recover','dispatch','dispatch-adaptive'].includes(command)&&(!process.stdin.isTTY||!process.stdout.isTTY))throw Error('DATAFLOW_INTERACTIVE_REQUIRED');
 if(process.platform!=='win32')process.umask(0o077);
 const q=openUnifiedMissionQueue(process.env.ETERNYX_UNIFIED_QUEUE_PATH,{mode:'local-rehearsal',scope});
 try{
  if(command==='submit')say(q.prepare(read(arg)));
  else if(command==='inspect')say(q.inspect(arg));
  else if(command==='list')say(q.summaries());
  else if(command==='status')say(q.status());
  else if(command==='telemetry')say(q.telemetry());
  else if(command==='leases')say(q.leaseStatus());
  else if(command==='schedule')say(q.previewSchedule(read(arg)));
  else if(command==='adaptive')say(q.previewAdaptiveSchedule(read(arg)));
  else if(command==='dispatch-adaptive'){
   const preview=q.previewAdaptiveSchedule(read(arg));say(preview);
   if(preview.selectedEventId===null){say({state:'no-admissible-mission'});return;}
   const confirmation=await confirm('DISPATCH ADAPTIVE '+preview.scheduleHash);
   const result=await q.dispatchAdaptive({policy:preview.policy,scheduleHash:preview.scheduleHash,confirmation});
   say(result?brief(result):{state:'idle'});
  }
  else if(command==='dispatch'){
   const preview=q.previewSchedule(read(arg));say(preview);
   if(preview.selectedEventId===null){say({state:'no-admissible-mission'});return;}
   const confirmation=await confirm('DISPATCH '+preview.scheduleHash);
   const result=await q.dispatchScheduled({policy:preview.policy,scheduleHash:preview.scheduleHash,confirmation});
   say(result?brief(result):{state:'idle'});
  }
  else if(command==='approve'){const r=q.inspect(arg);if(r.state!=='awaiting_review')throw Error('DURABLE_DATAFLOW_INACTIVE');say(r);say(brief(q.approve({eventId:arg,reviewHash:r.reviewHash,confirmation:await confirm('APPROVE '+r.reviewHash)})));}
  else if(command==='cancel'){say(q.inspect(arg));await confirm('CANCEL '+arg);say(brief(q.cancel(arg)));}
  else if(command==='stop'){const r=q.inspect(arg);if(r.state!=='running')throw Error('DURABLE_DATAFLOW_INACTIVE');say(r);say(q.requestStop({eventId:arg,reviewHash:r.reviewHash,confirmation:await confirm('STOP '+r.reviewHash)}));}
  else if(command==='recover'){say(q.inspect(arg));await confirm('MARK_DEAD_OWNER_INTERRUPTED '+arg);say(brief(q.recover({eventId:arg,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'})));}
  else await worker(q,arg==='--watch');
 }finally{q.close();}
}
try{await main(process.argv.slice(2));}catch(e){console.error(typeof e.message==='string'&&/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message)?e.message:'DATAFLOW_COMMAND_FAILED');process.exitCode=1;}
