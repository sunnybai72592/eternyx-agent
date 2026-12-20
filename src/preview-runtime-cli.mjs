import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import http from 'node:http';
import {createOllamaAdapter} from './ollama.mjs';
import {createModelRouter} from './model-router.mjs';
import {createHostedProviderAdapter,createHostedProviderScreener,DEFAULT_HOSTED_BASE_URL,DEFAULT_HOSTED_MODEL,DEFAULT_HOSTED_HOSTS} from './hosted-provider.mjs';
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
// The host is the interface the service binds to. A local rehearsal binds
// every interface so the preview host can reach it; a deployment binds the
// interface its proxy points at, which is one address, not every one.
const host=process.env.ETERNYX_PREVIEW_HOST||'0.0.0.0';
// The request log. One JSON object per line, so a log shipper can read it
// without a parser, and it names the request, the route, the status and how
// long it took. It carries no account, no key and no body.
const logEnabled=process.env.ETERNYX_PREVIEW_LOG!=='0';
const logger=logEnabled?record=>process.stdout.write(JSON.stringify(record)+'\n'):null;
const root=process.env.ETERNYX_PREVIEW_ROOT||DEFAULT_ROOT;
const model=process.env.ETERNYX_MODEL||DEFAULT_MODEL;
const ollamaPort=Number(process.env.ETERNYX_OLLAMA_PORT)||11434;
mkdirSync(root,{recursive:true});
const accountsPath=join(root,'accounts.sqlite');
const memoryPath=join(root,'memory.sqlite');
const historyPath=join(root,'missions.sqlite');
// The agent keeps its own durable stores: one file for the threads it has
// run and one for what it remembers about the account.
const museThreadsPath=join(root,'muse-threads.sqlite');
const museMemoryPath=join(root,'muse-memory.sqlite');
const available=await probeModel(ollamaPort);
const modelEnabled=process.env.ETERNYX_PREVIEW_MODEL!=='0'&&available;
// The hosted chat path is opt-in. It is the one surface of the preview that
// can leave this machine, so an operator turns it on deliberately and the
// session reports the locality rather than the operator remembering it.
const hostedEnabled=process.env.ETERNYX_PREVIEW_HOSTED_CHAT==='1';
// Planning may also run on the hosted provider. It is a separate switch
// because planning is the step that proposes what the machine will do: an
// operator turns it on deliberately, and the session then reports that
// planning leaves this machine.
const hostedPlanningEnabled=process.env.ETERNYX_PREVIEW_HOSTED_PLANNING==='1';
const hostedHosts=(process.env.ETERNYX_HOSTED_ALLOWED_HOSTS||DEFAULT_HOSTED_HOSTS.join(',')).split(',').map(v=>v.trim()).filter(Boolean);
const hostedModel=process.env.ETERNYX_HOSTED_MODEL||DEFAULT_HOSTED_MODEL;
const hostedBaseUrl=process.env.ETERNYX_HOSTED_BASE_URL||DEFAULT_HOSTED_BASE_URL;
const hostedApiKey=process.env.ETERNYX_HOSTED_API_KEY||null;
const router=modelEnabled?createModelRouter({
 mode:'local-rehearsal',
 providers:[{id:'local-model',adapter:createOllamaAdapter({enabled:true,model,port:ollamaPort}),maxActive:2}],
 routes:hostedEnabled?{planning:'local-model'}:{chat:'local-model',planning:'local-model'},
 maxCalls:256,
 maxActive:2,
 maxInputBytes:2097152,
 maxDurationMs:120000
}):null;
// The hosted router carries a different mode because it is a different
// locality. It cannot hold the local provider: a router whose status says
// every provider is remote must not be holding a loopback one.
const hostedRouter=(hostedEnabled||hostedPlanningEnabled)?createModelRouter({
 mode:'hosted-candidate',
 providers:[{id:'hosted-candidate',adapter:createHostedProviderAdapter({
  enabled:true,
  baseUrl:hostedBaseUrl,
  model:hostedModel,
  allowedHosts:hostedHosts,
  apiKey:hostedApiKey,
  screener:createHostedProviderScreener()
 }),maxActive:2}],
 routes:hostedPlanningEnabled?{chat:'hosted-candidate',planning:'hosted-candidate'}:{chat:'hosted-candidate'},
 maxCalls:256,
 maxActive:2,
 maxInputBytes:2097152,
 maxDurationMs:120000
}):null;
// Registration can be closed by an operator without changing the code: a
// public preview that should be read-only is one environment variable away.
const registrationEnabled=process.env.ETERNYX_PREVIEW_REGISTRATION!=='0';
const runtime=await startPreviewRuntime({
  port,
  host,
  logger,
  serviceName:'eternyx-preview',
  accountsPath,
  memoryPath,
  historyPath,
  museThreadsPath,
  museMemoryPath,
 modelRouter:router,
 modelName:modelEnabled?model:null,
 chatRouter:hostedEnabled?hostedRouter:null,
 chatModelName:hostedEnabled?hostedModel:null,
 chatLocality:hostedEnabled?'remote':'local',
 planningRouter:hostedPlanningEnabled?hostedRouter:null,
 planningModelName:hostedPlanningEnabled?hostedModel:null,
 planningLocality:hostedPlanningEnabled?'remote':'local',
 allowRegistration:registrationEnabled
});
console.log('ETERNYX live preview on '+runtime.origin);
console.log('Liveness '+runtime.origin+'/api/health · readiness '+runtime.origin+'/api/ready');
console.log(modelEnabled?'Local model '+model+' enabled for planning.':'Local model disabled: no Ollama model server answered on 127.0.0.1:'+ollamaPort+'.');
console.log(modelEnabled?'The agent is on: it plans a goal, runs the local tools and asks before anything else.':'The agent is off: it needs the local model to plan with.');
console.log(hostedEnabled?'Hosted chat enabled: chat runs on '+hostedModel+' at '+hostedBaseUrl+'. Messages leave this machine.':'Hosted chat disabled: chat runs on the local model.');
console.log(hostedPlanningEnabled?'Hosted planning enabled: the agent plans on '+hostedModel+' at '+hostedBaseUrl+'. Goals leave this machine.':'Hosted planning disabled: the agent plans on the local model.');
console.log('Accounts and memory live in '+root+'.');
console.log(registrationEnabled?'Account creation is open.':'Account creation is closed: existing accounts can sign in.');
console.log('Preview rehearsal. Local sandbox runtime, not a production deployment.');
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{router?.close();hostedRouter?.close();await runtime.close();process.exitCode=0;});
