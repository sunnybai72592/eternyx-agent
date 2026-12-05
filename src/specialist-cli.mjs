import {createInterface} from 'node:readline';
import {parseSpecialistArgs,runSpecialistConsole} from './specialist-console.mjs';
import {terminalJson} from './native-dataflow-operator.mjs';
let rl;
try{
 const args=process.argv.slice(2),config=parseSpecialistArgs(args);
 if(config.interactive&&(!process.stdin.isTTY||!process.stdout.isTTY||!process.stderr.isTTY))throw Error('SPECIALIST_OPERATOR_INTERACTIVE_REQUIRED');
 if(process.platform!=='win32')process.umask(0o077);
 let ask;
 if(config.interactive){
  rl=createInterface({input:process.stdin,output:process.stderr,terminal:true});
  const lines=rl[Symbol.asyncIterator]();
  ask=async command=>{process.stderr.write('Type exactly: '+command+'\n');const line=await lines.next();return line.done?null:line.value;};
 }
 const result=await runSpecialistConsole(args,{write:line=>console.log(line),ask});
 if(result.state==='declined')process.exitCode=2;
 else if(['execute','publish'].includes(config.action)&&result.state!=='completed')process.exitCode=1;
}catch(e){const error=typeof e?.message==='string'&&/^[A-Z][A-Z0-9_]{2,100}$/.test(e.message)?e.message:'SPECIALIST_OPERATOR_FAILED';console.error(terminalJson({state:'failed',error}));process.exitCode=1;}
finally{rl?.close();}
