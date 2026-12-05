import {runNativeBenchmark} from './native-intelligence-benchmark.mjs';
try{
 const args=process.argv.slice(2);
 if(args.length!==2||args[0]!=='--seed')throw Error('Usage: node src/native-intelligence-benchmark-cli.mjs --seed <32 lowercase hex digits>');
 const report=await runNativeBenchmark({seed:args[1],consent:'RUN_FIXED_SYNTHETIC_NATIVE_BENCHMARK'});
 console.log(JSON.stringify(report,null,2));process.exitCode=report.allPassed?0:1;
}catch(e){console.error(e.message);process.exitCode=2;}
