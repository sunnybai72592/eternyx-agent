import {startLocalWeb} from './local-web.mjs';
import {createOllamaAdapter} from './ollama.mjs';
import {createModelRouter} from './model-router.mjs';
import {openMemoryStore} from './memory.mjs';
import {isAbsolute,relative,dirname,join} from 'node:path';
import {realpathSync,lstatSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
let memoryStore=null,router=null;
try {
 const local=process.env.ETERNYX_LOCAL_MODEL==='1'?createOllamaAdapter({enabled:true,model:process.env.ETERNYX_MODEL}):null;
 if(local)router=createModelRouter({mode:'local-rehearsal',providers:[{id:'local-model',adapter:local,maxActive:1}],routes:{chat:'local-model',planning:'local-model'},maxCalls:256,maxActive:1,maxInputBytes:2097152});
 const memoryPath=process.env.ETERNYX_MEMORY_PATH;
 if(memoryPath){
  if(!isAbsolute(memoryPath))throw Error('INVALID_MEMORY_PATH');
  const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
  const path=join(realpathSync(dirname(memoryPath)),memoryPath.split(/[\\/]/).pop());
  const rel=relative(root,path);
  if(!rel||(!rel.startsWith('..'+(process.platform==='win32'?'\\':'/'))&&rel!=='..'&&!isAbsolute(rel)))throw Error('MEMORY_PATH_IN_REPOSITORY');
  if(existsSync(path)&&(!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink()))throw Error('INVALID_MEMORY_FILE');
  memoryStore=openMemoryStore(path);
 }
 const web=await startLocalWeb({modelRouter:router,memoryStore});
 console.log(memoryStore?'Explicit local memory enabled. Keep the database private.':'Local SQLite memory disabled.');
 console.log(router?'Local model planning enabled. Ensure Ollama cloud features are disabled.':'Local model planning disabled. Manual tools available.');
 console.log('ETERNYX local workspace: '+web.origin);
 console.log('Local trusted operator only. Do not expose this port or use a tunnel.');
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{router?.close();await web.close();memoryStore?.close();process.exitCode=0;});
}catch{memoryStore?.close();console.error('Unable to start local workspace. Check port 4173, model tag and optional private memory path.');process.exitCode=1;}
