import {measureReleasePerformance} from './release-performance.mjs';
try{
 const report=await measureReleasePerformance();
 console.log(JSON.stringify(report,null,2));
 if(report.state!=='passed')process.exitCode=1;
}catch(e){
 console.error(JSON.stringify({schema:'eternyx-release-performance-v1',state:'failed',error:e.message}));
 process.exitCode=1;
}
