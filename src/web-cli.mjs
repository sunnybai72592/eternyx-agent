import {startLocalWeb} from './local-web.mjs';
import {createOllamaAdapter} from './ollama.mjs';
import {createModelRouter} from './model-router.mjs';
import {openMemoryStore} from './memory.mjs';
import {openOperatingCycles} from './operating-cycles.mjs';
import {operatingCycleScope} from './operations-api.mjs';
import {openObjectiveQueue} from './objective-queue.mjs';
import {isAbsolute,relative,dirname,join} from 'node:path';
import {realpathSync,lstatSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {openEngineeringRegistry} from './engineering-registry.mjs';
import {openEngineeringJournal} from './engineering-journal.mjs';
import {openControlPlane} from './control-plane.mjs';
import {openMissionConsoleHost} from './mission-console-host.mjs';
let memoryStore=null,router=null,queueStore=null,cycleStore=null,engineeringRegistry=null,engineeringPipelineJournal=null,controlPlane=null,consoleHost=null;
// The control plane reads the same stores the operator's review CLIs read, so
// the workspace can answer "is the system healthy" in one call.
function controlPlaneKey(){
 const raw=process.env.ETERNYX_AUDIT_CHAIN_KEY;
 if(typeof raw!=='string'||!/^[0-9a-f]{64,}$/i.test(raw))return null;
 return Buffer.from(raw,'hex');
}
function privatePath(value){
 if(!isAbsolute(value))throw Error('INVALID_PRIVATE_PATH');
 const root=realpathSync(fileURLToPath(new URL('..',import.meta.url))),path=join(realpathSync(dirname(value)),value.split(/[\\/]/).pop());
 const rel=relative(root,path);
 if(!rel||(!rel.startsWith('..'+(process.platform==='win32'?'\\':'/'))&&rel!=='..'&&!isAbsolute(rel)))throw Error('PRIVATE_PATH_IN_REPOSITORY');
 try{if(!lstatSync(path).isFile())throw Error('INVALID_PRIVATE_FILE');}catch(e){if(e.code!=='ENOENT')throw e;}
 return path;
}
// Capture and remove the secret before any application children can inherit it.
const privateReleaseToken=process.env.ETERNYX_RELEASE_GITHUB_TOKEN;
delete process.env.ETERNYX_RELEASE_GITHUB_TOKEN;
const privateReleaseRepo=process.env.ETERNYX_RELEASE_PRIVATE_REPO;
const releasePrivateConfig=privateReleaseToken===undefined&&privateReleaseRepo===undefined
 ?null:{repository:privateReleaseRepo,token:privateReleaseToken};
try {
 const pipelineEnabled=process.env.ETERNYX_ENGINEERING_PIPELINE==='1';
 const local=process.env.ETERNYX_LOCAL_MODEL==='1'?createOllamaAdapter({enabled:true,model:process.env.ETERNYX_MODEL}):null;
 if(local)router=createModelRouter({mode:'local-rehearsal',providers:[{id:'local-model',adapter:local,maxActive:1}],routes:{chat:'local-model',planning:'local-model',...(pipelineEnabled?{engineering:'local-model'}:{})},maxCalls:256,maxActive:1,maxInputBytes:2097152});
 const memoryPath=process.env.ETERNYX_MEMORY_PATH;
 if(memoryPath)memoryStore=openMemoryStore(privatePath(memoryPath));
 if(process.env.ETERNYX_QUEUE_PATH)queueStore=openObjectiveQueue(privatePath(process.env.ETERNYX_QUEUE_PATH),{mode:'local-rehearsal'});
 if(process.env.ETERNYX_CYCLES_PATH)cycleStore=openOperatingCycles(privatePath(process.env.ETERNYX_CYCLES_PATH),{mode:'offline-review',scope:operatingCycleScope()});
 const engineeringEnabled=process.env.ETERNYX_ENGINEERING_REHEARSAL==='1';
 if(pipelineEnabled&&(!engineeringEnabled||!router))throw Error('PIPELINE_LOCKED');
 const engineeringPipelineAdapter=pipelineEnabled?router.adapter('engineering'):null;
 const journalDir=process.env.ETERNYX_ENGINEERING_JOURNAL_DIR;
 if(journalDir){
  if(!pipelineEnabled||process.env.ETERNYX_ENGINEERING_JOURNAL!=='1')throw Error('PIPELINE_JOURNAL_LOCKED');
  if(realpathSync(journalDir)!==journalDir)throw Error('PIPELINE_JOURNAL_PRIVATE');
  privatePath(join(journalDir,'engineering-missions.sqlite'));
  engineeringPipelineJournal=openEngineeringJournal({mode:'local-rehearsal',directory:journalDir,scope:{actor:'local-operator',tenant:'local'}});
 }
 const registryDir=process.env.ETERNYX_ENGINEERING_REGISTRY_DIR;
 if(registryDir){
  if(!engineeringEnabled||process.env.ETERNYX_ENGINEERING_REGISTRY!=='1')throw Error('REGISTRY_LOCKED');
  if(realpathSync(registryDir)!==registryDir)throw Error('REGISTRY_PRIVATE_DIRECTORY_REQUIRED');
  privatePath(join(registryDir,'engineering-registry.sqlite'));
  engineeringRegistry=openEngineeringRegistry({mode:'local-rehearsal',directory:registryDir,scope:{actor:'local-operator',tenant:'local'}});
 }
 const missionDemoEnabled=process.env.ETERNYX_MISSION_DEMO==='1';
 const missionDemoPath=missionDemoEnabled?process.env.ETERNYX_RUNTIME_QUEUE_PATH:null;
 if(missionDemoEnabled&&!missionDemoPath)throw Error('MISSION_DEMO_PRIVATE_QUEUE_REQUIRED');
 const specialistPath=process.env.ETERNYX_SPECIALIST_PATH?privatePath(process.env.ETERNYX_SPECIALIST_PATH):null;
 if(specialistPath&&(!memoryStore||specialistPath===privatePath(memoryPath)))throw Error('SPECIALIST_PRIVATE_STORE_REQUIRED');
  controlPlane=openControlPlane({env:process.env,key:controlPlaneKey()});
  // The mission console reads the same records the operator's review CLIs read.
  // It is opened only when every store it needs is already on disk, so the
  // workspace never creates an empty database to show an empty mission list.
  consoleHost=openMissionConsoleHost({
   runtimePath:process.env.ETERNYX_OBJECTIVE_RUNTIME_PATH?privatePath(process.env.ETERNYX_OBJECTIVE_RUNTIME_PATH):null,
   ledgerPath:process.env.ETERNYX_COST_LEDGER_PATH?privatePath(process.env.ETERNYX_COST_LEDGER_PATH):null,
   contractPath:process.env.ETERNYX_EXPECTATION_CONTRACT_PATH?privatePath(process.env.ETERNYX_EXPECTATION_CONTRACT_PATH):null,
   chainPath:process.env.ETERNYX_AUDIT_CHAIN_PATH?privatePath(process.env.ETERNYX_AUDIT_CHAIN_PATH):null,
   reEngagementPath:process.env.ETERNYX_STALE_MANDATE_PATH?privatePath(process.env.ETERNYX_STALE_MANDATE_PATH):null,
   key:controlPlaneKey(),
   scope:{actor:process.env.ETERNYX_SCOPE_ACTOR??'local-operator',tenant:process.env.ETERNYX_SCOPE_TENANT??'local'}
  });
  console.log(consoleHost.console?'Mission console enabled over the configured local records.':'Mission console disabled. Configure the runtime, ledger, contract and audit chain paths, and the audit chain key, to enable it.');
  const web=await startLocalWeb({releaseDetectiveEnabled:process.env.ETERNYX_RELEASE_DETECTIVE==='1',releasePrivateConfig,specialistPath,modelRouter:router,memoryStore,queueStore,cycleStore,engineeringEnabled,engineeringRegistry,engineeringPipelineAdapter,engineeringPipelineJournal,missionDemoPath,controlPlane,missionConsole:consoleHost.console});
 if(missionDemoEnabled)console.log('Mission Control background demo enabled. Start a separate demo worker to run approved samples.');
 console.log(engineeringEnabled?'Explicit local application engineering enabled. Synthetic fixtures only.':'Local application engineering disabled.');
 console.log(cycleStore?'Explicit local operating cycles enabled. Keep the database private.':'Local operating cycles disabled.');
 console.log(memoryStore?'Explicit local memory enabled. Keep the database private.':'Local SQLite memory disabled.');
 console.log(router?'Local model planning enabled. Ensure Ollama cloud features are disabled.':'Local model planning disabled. Manual tools available.');
 console.log('ETERNYX local workspace: '+web.origin);
 console.log('Local trusted operator only. Do not expose this port or use a tunnel.');
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{router?.close();await web.close();consoleHost?.close();memoryStore?.close();queueStore?.close();cycleStore?.close();engineeringRegistry?.close();engineeringPipelineJournal?.close();controlPlane?.close();process.exitCode=0;});
}catch(error){consoleHost?.close();memoryStore?.close();queueStore?.close();cycleStore?.close();engineeringRegistry?.close();engineeringPipelineJournal?.close();controlPlane?.close();console.error(error?.message==='INVALID_PRIVATE_RELEASE_CONFIG'?'Release Detective private access needs both the configured repository and a fine-grained token, and must be enabled.':'Unable to start local workspace. Check port 4173, model tag and optional private database paths.');process.exitCode=1;}
