// Fixed subprocess entrypoint. Input is a bounded task, never a shell command.
import {executeMission} from './core.mjs';
try{
 const chunks=[];let size=0;
 for await(const chunk of process.stdin){
  size+=chunk.length;if(size>65536)throw Error('PROCESS_INPUT_LIMIT');
  chunks.push(chunk);
 }
 const task=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
 const result=executeMission({objective:'Reviewed local subprocess task',tasks:[task]});
 process.stdout.write(JSON.stringify({receipt:result.receipts[0]}));
}catch{process.exitCode=1;}
