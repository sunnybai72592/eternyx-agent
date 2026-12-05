import {createInterface} from 'node:readline/promises';
import {runQualificationConsole} from './qualification-evidence-console.mjs';
const args=process.argv.slice(2);
const interactive=process.stdin.isTTY===true&&process.stdout.isTTY===true;
let rl;
try{
 process.exitCode=await runQualificationConsole(args,{interactive,ask:async command=>{rl??=createInterface({input:process.stdin,output:process.stdout});return rl.question('Type '+command+' to continue: ')}});
}finally{rl?.close()}
