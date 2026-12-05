import {createInterface} from 'node:readline';
import {parseCognitiveArgs,runCognitiveConsole,safeCognitiveJSON} from './cognitive-console.mjs';
let rl;
try{
 const args=process.argv.slice(2),config=parseCognitiveArgs(args);
 if(config.interactive&&(!process.stdin.isTTY||!process.stdout.isTTY))throw Error('COGNITIVE_CONSOLE_INTERACTIVE_REQUIRED');
 if(process.platform!=='win32')process.umask(0o077);
 let ask;
 if(config.interactive){
  rl=createInterface({input:process.stdin,output:process.stdout,terminal:true});
  const lines=rl[Symbol.asyncIterator]();
  ask=async prompt=>{process.stdout.write(prompt+'\n');const line=await lines.next();return line.done?null:line.value;};
 }
 const result=await runCognitiveConsole(args,{write:line=>console.log(line),ask});
 if(['declined','cancelled'].includes(result.state)&&config.command!=='cancel')process.exitCode=2;
}catch(e){
 const code=typeof e.message==='string'&&/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message)?e.message:'COGNITIVE_CONSOLE_FAILED';
 console.error(safeCognitiveJSON({state:'failed',error:code}));process.exitCode=1;
}finally{rl?.close();}
