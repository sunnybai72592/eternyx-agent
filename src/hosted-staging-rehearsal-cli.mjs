import {runHostedStagingRehearsal} from './hosted-staging-rehearsal.mjs';

if(process.argv.length!==2){
 console.error('Usage: node src/hosted-staging-rehearsal-cli.mjs');
 process.exitCode=2;
}else{
 const report=await runHostedStagingRehearsal();
 console.log(JSON.stringify(report,null,2));
 process.exitCode=report.passed?0:1;
}
