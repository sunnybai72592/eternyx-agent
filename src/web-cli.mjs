import {startLocalWeb} from './local-web.mjs';
import {createOllamaAdapter} from './ollama.mjs';
try {
 const modelAdapter=process.env.ETERNYX_LOCAL_MODEL==='1'?createOllamaAdapter({enabled:true,model:process.env.ETERNYX_MODEL}):null;
 const web=await startLocalWeb({modelAdapter});
 console.log(modelAdapter?'Local model planning enabled. Ensure Ollama cloud features are disabled.':'Local model planning disabled. Manual tools available.');
 console.log('ETERNYX local workspace: '+web.origin);
 console.log('Local trusted operator only. Do not expose this port or use a tunnel.');
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{await web.close();process.exitCode=0;});
}catch{console.error('Unable to start local workspace. Check port 4173 and any explicitly configured local model tag.');process.exitCode=1;}
