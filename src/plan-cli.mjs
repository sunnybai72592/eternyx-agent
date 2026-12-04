import { createPlanner } from './planner.mjs';
import { createOllamaAdapter } from './ollama.mjs';
try {
 if(process.argv.length!==3)throw Error('Usage: npm run plan -- "objective"');
 const adapter=createOllamaAdapter({enabled:process.env.ETERNYX_LOCAL_MODEL==='1',model:process.env.ETERNYX_MODEL});
 const plan=await createPlanner(adapter).plan(process.argv[2]);
 console.log(JSON.stringify(plan,null,2));
} catch(e){
 console.error(JSON.stringify({status:'failed',error:e instanceof Error?e.message:'UNKNOWN_ERROR',executed:false}));
 process.exitCode=1;
}
