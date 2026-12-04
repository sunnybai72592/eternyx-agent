import {runLocalModelAcceptance} from './local-model-acceptance.mjs';
try{
 if(process.argv.length!==2)throw Error('NO_ARGUMENTS_ALLOWED');
 const report=await runLocalModelAcceptance({enabled:process.env.ETERNYX_LOCAL_MODEL==='1',offlineConfirmed:process.env.ETERNYX_ACCEPT_LOCAL_SYNTHETIC==='I_CONFIRM_OFFLINE_AND_APPROVE_FIXED_SYNTHETIC_CASES',model:process.env.ETERNYX_MODEL});
 console.log(JSON.stringify(report,null,2));if(!report.passed)process.exitCode=1;
}catch(e){console.error(JSON.stringify({passed:false,error:e.message}));process.exitCode=1;}
