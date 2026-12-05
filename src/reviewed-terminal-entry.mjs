import {createInterface} from 'node:readline/promises';
import {createOllamaAdapter} from './ollama.mjs';
import {runReviewedTerminal} from './reviewed-session-terminal.mjs';
export async function reviewedCli(args,{env=process.env,input=process.stdin,output=process.stdout,error=process.stderr,adapterFactory=createOllamaAdapter,interfaceFactory=createInterface}={}){
 const usage='Usage: node src/reviewed-terminal-cli.mjs <actor> <tenant> <objective> [export.json]';
 if(args.length===1&&args[0]==='--help'){output.write(usage+'\n');return 0}
 if(![3,4].includes(args.length)||!args.every(x=>typeof x==='string')||!args.slice(0,2).every(x=>/^[A-Za-z0-9_-]{1,64}$/.test(x))||!args[2].trim()||args[2].length>2000||(args.length===4&&(!args[3].endsWith('.json')||args[3].includes('\0')))){error.write('INVALID_ARGUMENTS\n');return 2}
 if(input.isTTY!==true||output.isTTY!==true){error.write('INTERACTIVE_TERMINAL_REQUIRED\n');return 2}
 if(env.ETERNYX_LOCAL_MODEL!=='1'){error.write('LOCAL_MODEL_DISABLED\n');return 2}
 let rl;
 try{
  const adapter=adapterFactory({enabled:true,model:env.ETERNYX_MODEL});
  rl=interfaceFactory({input,output,terminal:true});
  const [actor,tenant,objective,destination]=args;
  return await runReviewedTerminal({adapter,context:{actor,tenant,resource:'local-compute'},request:{objective,evidenceIds:[]},destination,interactive:true,ask:command=>rl.question('Type '+command+' to continue: '),write:line=>output.write(line+'\n')});
 }catch{error.write('LOCAL_WORKFLOW_FAILED\n');return 1}
 finally{rl?.close()}
}
