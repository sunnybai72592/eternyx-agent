import {createInterface} from 'node:readline';
import {parseComparisonConsoleArgs,runComparisonConsole,safeConsoleJSON} from './comparison-console.mjs';
let rl;
try{
 const argv=process.argv.slice(2),config=parseComparisonConsoleArgs(argv);
 if(config.command==='run'&&(!process.stdin.isTTY||!process.stdout.isTTY))throw Error('INTERACTIVE_TERMINAL_REQUIRED');
 let ask;
 if(config.command==='run'){
  rl=createInterface({input:process.stdin,output:process.stdout,terminal:true});
  const lines=rl[Symbol.asyncIterator]();
  ask=async prompt=>{process.stdout.write(prompt);const next=await lines.next();return next.done?null:next.value;};
 }
 const result=await runComparisonConsole(argv,{write:line=>console.log(line),ask});
 if(config.command==='run'&&result.state!=='completed')process.exitCode=result.state==='cancelled'?2:1;
}catch(e){console.error(safeConsoleJSON({state:'failed',error:e instanceof Error?e.message:'UNKNOWN_ERROR'}));process.exitCode=1;}
finally{rl?.close();}
