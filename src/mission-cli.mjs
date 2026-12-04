import { createInterface } from 'node:readline/promises';
import { createMissionSession } from './mission-session.mjs';
import { createOllamaAdapter } from './ollama.mjs';

// Escape terminal controls and invisible Unicode formatting in model output.
const display = value => JSON.stringify(value,null,2).replace(/[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
let rl;
try{
 if(process.argv.length!==3)throw Error('Usage: npm run mission -- "objective"');
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('INTERACTIVE_TERMINAL_REQUIRED');
 const adapter=createOllamaAdapter({enabled:process.env.ETERNYX_LOCAL_MODEL==='1',model:process.env.ETERNYX_MODEL});
 const session=createMissionSession({adapter,context:{actor:'local-operator',tenant:'local',resource:'local-compute'}});
 const plan=await session.prepare(process.argv[2]);
 console.log(display(plan));
 if(plan.state==='awaiting_review'){
  rl=createInterface({input:process.stdin,output:process.stdout});
  const expected='APPROVE '+plan.reviewHash;
  const answer=await rl.question('Review every task above. Type '+expected+' to execute locally, or anything else to cancel: ');
  rl.close();rl=null;
  if(answer===expected){
   session.approve(plan.reviewHash);
   const final=session.execute();
   console.log(display(final));
   if(final.state!=='completed')process.exitCode=1;
  }else console.log(display(session.cancel()));
 }else if(plan.state==='failed')process.exitCode=1;
}catch(e){
 console.error(display({state:'failed',error:e instanceof Error?e.message:'UNKNOWN_ERROR'}));
 process.exitCode=1;
}finally{rl?.close();}
