import {runRecoveryDrill} from './recovery-drill.mjs';
try{
 const results=await runRecoveryDrill();
 console.log(JSON.stringify({schema:'eternyx-recovery-drill-v1',state:'passed',stores:results},null,2));
}catch(e){
 console.error(JSON.stringify({schema:'eternyx-recovery-drill-v1',state:'failed',error:e.message}));
 process.exitCode=1;
}
