import {runStagingCheckpointDrill} from './staging-checkpoint-drill.mjs';

if(process.argv.length!==2){
 console.error('Usage: node src/staging-checkpoint-drill-cli.mjs');
 process.exitCode=2;
}else{
 const report=await runStagingCheckpointDrill();
 console.log(JSON.stringify(report,null,2));
 process.exitCode=report.passed?0:1;
}
