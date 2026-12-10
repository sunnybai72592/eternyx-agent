import {evaluateLocalReasoning} from './local-reasoning-evaluation.mjs';
try{
 if(process.argv.length>3)throw Error('EXPECTED_OPTIONAL_SEED');
 const report=await evaluateLocalReasoning({
  enabled:process.env.ETERNYX_LOCAL_MODEL==='1',
  offlineConfirmed:process.env.ETERNYX_EVALUATE_REASONING==='I_CONFIRM_OFFLINE_FIXED_TOOL_REASONING',
  model:process.env.ETERNYX_MODEL,seed:process.argv[2],
  port:Number(process.env.ETERNYX_MODEL_PORT??11434),
  timeoutMs:Number(process.env.ETERNYX_MODEL_TIMEOUT_MS??120000)
 });
 console.log(JSON.stringify(report,null,2));
 if(!report.allPassed)process.exitCode=1;
}catch(e){console.error(JSON.stringify({complete:false,error:e.message}));process.exitCode=2;}
