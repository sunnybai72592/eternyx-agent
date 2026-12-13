import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import http from 'node:http';
import {createOllamaAdapter} from './ollama.mjs';
import {createModelRouter} from './model-router.mjs';
import {startPreviewRuntime} from './preview-runtime.mjs';

const DEFAULT_MODEL='qwen2.5:1.5b';
const DEFAULT_ROOT='/tmp/eternyx-preview';

function probeModel(port){
 return new Promise(resolve=>{
  const req=http.request({hostname:'127.0.0.1',port,path:'/api/tags',method:'GET',agent:false},res=>{
   res.resume();
   res.on('end',()=>resolve(res.statusCode===200));
  });
  req.on('error',()=>resolve(false));
  req.setTimeout(2000,()=>{req.destroy();resolve(false);});
  req.end();
 });
}

const port=Number(process.env.PORT)||4000;
const root=process.env.ETERNYX_PREVIEW_ROOT||DEFAULT_ROOT;
const model=process.env.ETERNYX_MODEL||DEFAULT_MODEL;
const ollamaPort=Number(process.env.ETERNYX_OLLAMA_PORT)||11434;
mkdirSync(root,{recursive:true});
const accountsPath=join(root,'accounts.sqlite');
const memoryPath=join(root,'memory.sqlite');
const available=await probeModel(ollamaPort);
const modelEnabled=process.env.ETERNYX_PREVIEW_MODEL!=='0'&&available;
const router=modelEnabled?createModelRouter({
 mode:'local-rehearsal',
 providers:[{id:'local-model',adapter:createOllamaAdapter({enabled:true,model,port:ollamaPort}),maxActive:2}],
 routes:{chat:'local-model',planning:'local-model'},
 maxCalls:256,
 maxActive:2,
 maxInputBytes:2097152,
 maxDurationMs:120000
}):null;
// Registration can be closed by an operator without changing the code: a
// public preview that should be read-only is one environment variable away.
const registrationEnabled=process.env.ETERNYX_PREVIEW_REGISTRATION!=='0';
const runtime=await startPreviewRuntime({port,accountsPath,memoryPath,modelRouter:router,modelName:modelEnabled?model:null,allowRegistration:registrationEnabled});
console.log('ETERNYX live preview on '+runtime.origin);
console.log(modelEnabled?'Local model '+model+' enabled for chat and planning.':'Local model disabled: no Ollama model server answered on 127.0.0.1:'+ollamaPort+'.');
console.log('Accounts and memory live in '+root+'.');
console.log(registrationEnabled?'Account creation is open.':'Account creation is closed: existing accounts can sign in.');
console.log('Preview rehearsal. Local sandbox runtime, not a production deployment.');
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{router?.close();await runtime.close();process.exitCode=0;});
