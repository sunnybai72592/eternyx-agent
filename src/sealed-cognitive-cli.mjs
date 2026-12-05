import {createInterface} from 'node:readline';
import {parseSealedArgs,runSealedOperator} from './sealed-cognitive-operator.mjs';
import {safeCognitiveJSON} from './cognitive-console.mjs';
let rl;
try{
 const args=process.argv.slice(2),c=parseSealedArgs(args);
 if(c.interactive&&(!process.stdin.isTTY||!process.stdout.isTTY))throw Error('SEALED_OPERATOR_INTERACTIVE_REQUIRED');
 process.umask(0o077);
 let ask;
 if(c.interactive){
  rl=createInterface({input:process.stdin,output:process.stdout,terminal:true});
  const lines=rl[Symbol.asyncIterator]();
  ask=async prompt=>{process.stderr.write(prompt+'\n');const v=await lines.next();return v.done?null:v.value;};
 }
 const r=await runSealedOperator(args,{write:line=>console.log(line),ask});
 if(r.state==='declined')process.exitCode=2;
}catch(e){console.error(safeCognitiveJSON({state:'failed',error:/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message??'')?e.message:'SEALED_OPERATOR_FAILED'}));process.exitCode=1;}
finally{rl?.close();}
