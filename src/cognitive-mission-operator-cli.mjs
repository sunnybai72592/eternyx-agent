import {createInterface} from 'node:readline';
import {parseMissionOperatorArgs,runMissionOperator} from './cognitive-mission-operator.mjs';
import {safeCognitiveJSON} from './cognitive-console.mjs';
let rl;
try{
 const args=process.argv.slice(2),c=parseMissionOperatorArgs(args);
 if(c.interactive&&(!process.stdin.isTTY||!process.stdout.isTTY))throw Error('COGNITIVE_OPERATOR_INTERACTIVE_REQUIRED');
 if(process.platform!=='win32')process.umask(0o077);
 let ask;
 if(c.interactive){
  rl=createInterface({input:process.stdin,output:process.stdout,terminal:true});
  const lines=rl[Symbol.asyncIterator]();
  ask=async prompt=>{process.stderr.write(prompt+'\n');const v=await lines.next();return v.done?null:v.value;};
 }
 const result=await runMissionOperator(args,{write:line=>console.log(line),ask});
 if(result.state==='declined')process.exitCode=2;
 else if(['failed','invalidated','expired'].includes(result.state)&&c.command==='approve')process.exitCode=1;
}catch(e){console.error(safeCognitiveJSON({state:'failed',error:/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message??'')?e.message:'COGNITIVE_OPERATOR_FAILED'}));process.exitCode=1;}
finally{rl?.close();}
