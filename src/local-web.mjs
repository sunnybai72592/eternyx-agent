import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {randomBytes,createHash} from 'node:crypto';
import {createMissionRuntime,validateMission} from './core.mjs';
import {createPlanner} from './planner.mjs';
import {createConversation,validateChatRequest} from './conversation.mjs';
import {selectMemoryRecords} from './contextual-memory.mjs';
import {rankMemory,relatedMemory} from './memory-retrieval.mjs';
import {createAccountPreview} from './account-preview.mjs';
import {inspectRelease,renderRelease} from './release-detective.mjs';
import {scopedReleaseGitHub} from './release-private-github.mjs';
import {createOperations} from './operations-api.mjs';
import {openMissionDemo} from './mission-demo-api.mjs';
import {createEngineeringAPI} from './engineering-api.mjs';
import {createSpecialistBrowser} from './specialist-browser.mjs';
const assets=new Map([['/release-detective.js',['release-detective.js','text/javascript; charset=utf-8']],['/specialists',['specialists.html','text/html; charset=utf-8']],['/specialists.js',['specialists.js','text/javascript; charset=utf-8']],['/mission-demo.js',['mission-demo.js','text/javascript; charset=utf-8']],['/engineering',['engineering.html','text/html; charset=utf-8']],['/engineering.js',['engineering.js','text/javascript; charset=utf-8']],['/operations',['operations.html','text/html; charset=utf-8']],['/missions',['missions.html','text/html; charset=utf-8']],['/missions.js',['missions.js','text/javascript; charset=utf-8']],['/operations.js',['operations.js','text/javascript; charset=utf-8']],['/',['index.html','text/html; charset=utf-8']],['/app.js',['app.js','text/javascript; charset=utf-8']],['/presentation.js',['presentation.js','text/javascript; charset=utf-8']],['/history.js',['history.js','text/javascript; charset=utf-8']],['/workspace-shell.js',['workspace-shell.js','text/javascript; charset=utf-8']],['/account.js',['account.js','text/javascript; charset=utf-8']],['/account',['account.html','text/html; charset=utf-8']],['/style.css',['style.css','text/css; charset=utf-8']]]);
const exact=(v,keys)=>v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const limit=65536;
const deny=code=>{throw Error(code);};
// Bound structural complexity before forwarding parsed JSON to any engine.
function checkJsonShape(value){
 const stack=[[value,0]];let nodes=0;
 while(stack.length){const [v,depth]=stack.pop();if(++nodes>20000||depth>32)deny('JSON_COMPLEXITY_LIMIT');if(v&&typeof v==='object'){for(const key of Object.keys(v)){if(['__proto__','constructor','prototype'].includes(key))deny('JSON_KEY_DENIED');stack.push([v[key],depth+1]);}}}
}
export async function startLocalWeb({port=4173,clock=Date.now,modelAdapter=null,modelRouter=null,memoryStore=null,accountOptions=null,queueStore=null,cycleStore=null,missionConsole=null,engineeringEnabled=false,engineeringRegistry=null,engineeringPipelineAdapter=null,engineeringPipelineJournal=null,missionDemoPath=null,specialistPath=null,releaseDetectiveEnabled=false,releaseFetch=fetch,releasePrivateConfig=null,controlPlane=null}={}){
 if(typeof releaseDetectiveEnabled!=='boolean'||typeof releaseFetch!=='function')deny('INVALID_RELEASE_DETECTIVE_CONFIG');
 if(accountOptions!==null&&releaseDetectiveEnabled)deny('ACCOUNT_PREVIEW_ISOLATION');
 if(releasePrivateConfig!==null&&!releaseDetectiveEnabled)deny('INVALID_PRIVATE_RELEASE_CONFIG');
 if(controlPlane!==null&&typeof controlPlane.status!=='function')deny('INVALID_CONTROL_PLANE_CONFIG');
 // The console is a workspace surface: it is opened only with a real console,
 // and it is refused to the account preview, which serves one isolated page.
 if(missionConsole!==null&&(typeof missionConsole!=='object'||typeof missionConsole.view!=='function'||typeof missionConsole.ask!=='function'||typeof missionConsole.missions!=='function'||typeof missionConsole.waiting!=='function'))deny('INVALID_MISSION_CONSOLE_CONFIG');
 const releaseLookup=releasePrivateConfig===null?releaseFetch:scopedReleaseGitHub(releasePrivateConfig,releaseFetch);
 let releaseBusy=false;
 if(missionDemoPath!==null&&(typeof missionDemoPath!=='string'||!missionDemoPath||clock!==Date.now))deny('INVALID_MISSION_DEMO_CONFIG');
 if(engineeringPipelineJournal!==null&&engineeringPipelineAdapter===null)deny('PIPELINE_JOURNAL_LOCKED');
 if(engineeringPipelineAdapter!==null&&!engineeringEnabled)deny('PIPELINE_LOCKED');
 if(engineeringRegistry!==null&&!engineeringEnabled)deny('REGISTRY_LOCKED');
 if(typeof engineeringEnabled!=='boolean')deny('INVALID_ENGINEERING_CONFIG');
 if(accountOptions!==null&&engineeringEnabled)deny('ACCOUNT_PREVIEW_ISOLATION');
 if(!Number.isInteger(port)||port<0||port>65535)deny('INVALID_PORT');
 if(modelAdapter!==null&&modelRouter!==null)deny('MODEL_CONFIG_CONFLICT');
 if(accountOptions!==null&&(modelAdapter!==null||modelRouter!==null||memoryStore!==null||queueStore!==null||cycleStore!==null||missionDemoPath!==null||specialistPath!==null||missionConsole!==null))deny('ACCOUNT_PREVIEW_ISOLATION');
 const account=accountOptions===null?null:createAccountPreview({authOptions:accountOptions,clock});
 const content=new Map([...assets].map(([route,[file,type]])=>[route,{type,body:readFileSync(new URL('../web/'+file,import.meta.url))}]));
 const operations=account?null:createOperations({clock,queueStore,cycleStore});
 const engineering=account?null:createEngineeringAPI({enabled:engineeringEnabled,clock,registry:engineeringRegistry,pipelineAdapter:engineeringPipelineAdapter,pipelineJournal:engineeringPipelineJournal});
 const token=randomBytes(32).toString('hex');
 const context={actor:'local-operator',tenant:'local',resource:'local-compute'};
 const planner=modelRouter!==null?createPlanner(modelRouter.adapter('planning')):modelAdapter===null?null:createPlanner(modelAdapter);
 const conversation=modelRouter!==null?createConversation(modelRouter.adapter('chat')):modelAdapter===null?null:createConversation(modelAdapter);
 const memory=memoryStore===null?null:memoryStore.scope({actor:'local-operator',tenant:'local'});
 let pending=null,planning=false;
 function review(mission){
  validateMission(mission);
  const reviewHash=digest(mission),reviewId=randomBytes(16).toString('hex');
  pending={mission,reviewHash,reviewId,createdAt:clock()};
  return {state:'awaiting_review',mission,reviewHash,reviewId};
 }
 let origin,host,missionDemo=null,specialists=null;
 const server=createServer({requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  const json=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
  if(req.headers.host!==host)return json(403,{error:'HOST_DENIED'});
  if(Object.keys(req.headers).some(k=>k==='forwarded'||k==='via'||k.startsWith('x-forwarded-')))return json(403,{error:'PROXY_DENIED'});
  // Permit only a user-initiated top-level navigation to the public HTML
  // entry point. Cross-site API requests, embedded documents and subresources
  // remain denied. The known tracking URL maps to the same static asset.
  const landing=req.method==='GET'&&(req.url==='/'||req.url==='/?utm_source=chatgpt.com');
  const userNavigation=landing&&req.headers['sec-fetch-mode']==='navigate'&&
    req.headers['sec-fetch-dest']==='document'&&req.headers['sec-fetch-user']==='?1';
  if(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site'])&&!userNavigation)return json(403,{error:'SITE_DENIED'});
  if(req.method==='GET'){
   if(req.url==='/api/session')return json(200,{token,releaseDetectiveEnabled,releasePrivateEnabled:releasePrivateConfig!==null,accountPreview:!!account,missionDemoEnabled:!!missionDemo,specialistsEnabled:!!specialists,engineeringEnabled:!account&&engineeringEnabled,missionsEnabled:!account&&missionConsole!==null,controlPlaneEnabled:!account&&controlPlane!==null,mode:account?'account-preview':planner?'local-model':'local-manual',planningEnabled:!!planner,chatEnabled:!!conversation,memoryEnabled:!!memory,tools:account?[]:['math.sum','text.stats','math.summary','text.find','data.columnTotals']});
   // Account preview mode serves only its own interface and shared stylesheet.
   const route=landing?(account?'/account':'/'):req.url;
   if(account&&!['/account','/account.js','/style.css'].includes(route))return json(404,{error:'NOT_FOUND'});
   if(!account&&['/account','/account.js'].includes(route))return json(404,{error:'NOT_FOUND'});
   const asset=content.get(route);
   if(!asset)return json(404,{error:'NOT_FOUND'});
   res.writeHead(200,{'Content-Type':asset.type});res.end(asset.body);return;
  }
  if(req.method!=='POST')return json(405,{error:'METHOD_DENIED'});
  if(req.headers.origin!==origin||req.headers['x-eternyx-token']!==token)return json(403,{error:'REQUEST_DENIED'});
  const accountRoutes=['/api/account/open','/api/account/sign-in','/api/account/status','/api/account/refresh','/api/account/sign-out'];
  if(account&&!accountRoutes.includes(req.url))return json(403,{error:'WORKSPACE_LOCKED'});
  if(!account&&accountRoutes.includes(req.url))return json(503,{error:'ACCOUNT_PREVIEW_DISABLED'});
  const operationRoutes=['/api/operations/catalog','/api/operations/recommend','/api/operations/prepare','/api/operations/execute','/api/operations/cancel','/api/operations/inspect','/api/operations/queue/list','/api/operations/queue/cancellations','/api/operations/queue/submit','/api/operations/queue/approve','/api/operations/queue/cancel','/api/operations/queue/dispatch','/api/operations/queue/recover','/api/operations/cycles/list','/api/operations/cycles/inspect','/api/operations/cycles/submit','/api/operations/cycles/analyze','/api/operations/cycles/cancel'];
  const missionDemoAction=req.url.startsWith('/api/mission-demo/')?req.url.slice('/api/mission-demo/'.length):null;
  if(missionDemoAction!==null&&!missionDemo)return json(404,{error:'NOT_FOUND'});
  const specialistRoutes=['catalog','sources','list','preview','retain','inspect','assess','verify','execute','cancel','recover'].map(a=>'/api/specialists/'+a);
  if(specialistRoutes.includes(req.url)&&!specialists)return json(503,{error:'SPECIALIST_BROWSER_DISABLED'});
  const engineeringRoutes=['/api/engineering/status','/api/engineering/prepare','/api/engineering/prepare-relational','/api/engineering/prepare-upgrade','/api/engineering/prepare-project','/api/engineering/project-history','/api/engineering/select-project','/api/engineering/registry-list','/api/engineering/registry-history','/api/engineering/registry-inspect','/api/engineering/registry-compare','/api/engineering/registry-publish-preview','/api/engineering/registry-publish','/api/engineering/registry-checkpoint','/api/engineering/registry-restore-preview','/api/engineering/registry-restore','/api/engineering/pipeline-status','/api/engineering/pipeline-prepare','/api/engineering/pipeline-select','/api/engineering/pipeline-start','/api/engineering/pipeline-recover','/api/engineering/pipeline-journal','/api/engineering/pipeline-infer','/api/engineering/pipeline-validate','/api/engineering/pipeline-finalize','/api/engineering/pipeline-cancel','/api/engineering/pipeline-export','/api/engineering/execute','/api/engineering/cancel','/api/engineering/inspect','/api/engineering/export'];
   if(!account&&missionDemoAction===null&&!specialistRoutes.includes(req.url)&&!engineeringRoutes.includes(req.url)&&!operationRoutes.includes(req.url)&&!['/api/release-detective','/api/review','/api/execute','/api/cancel','/api/plan','/api/chat','/api/status','/api/memory/list','/api/memory/search','/api/memory/rank','/api/memory/related','/api/memory/save','/api/memory/remove'].includes(req.url)&&!['/api/missions','/api/mission/view','/api/mission/ask','/api/re-engagements'].includes(req.url))return json(404,{error:'NOT_FOUND'});
  if(req.headers['content-type']!=='application/json')return json(415,{error:'CONTENT_TYPE_DENIED'});
  if(!/^\d+$/.test(req.headers['content-length']??''))return json(411,{error:'LENGTH_REQUIRED'});
  if(Number(req.headers['content-length'])>limit)return json(413,{error:'BODY_TOO_LARGE'});
  try{
   const chunks=[];let size=0;
   for await(const chunk of req){size+=chunk.length;if(size>limit)deny('BODY_TOO_LARGE');chunks.push(chunk);}
   const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
   checkJsonShape(body);
   if(req.url==='/api/release-detective'){
    if(!releaseDetectiveEnabled)return json(503,{error:'RELEASE_DETECTIVE_DISABLED'});
    if(!exact(body,['repo','base','head','consent'])||body.consent!==true)return json(400,{error:'RELEASE_REVIEW_REQUIRED'});
    if(releaseBusy)return json(409,{error:'RELEASE_DETECTIVE_BUSY'});
    releaseBusy=true;
    try{
     const report=await inspectRelease(body,releaseLookup);
     const {changes,checks,deployments}=report;
     const partial=[changes,checks,deployments,...(deployments.records??[]).map(x=>x.statuses)].some(x=>x.state!=='observed'||x.possiblyTruncated);
     const sources=[changes.url,...checks.runs?.map(x=>x.url)??[],...deployments.records?.map(x=>x.statuses.latestObserved?.source??x.statuses.source)??[]].filter(Boolean);
     if(!res.destroyed)return json(200,{summary:renderRelease(report),partial,sources});
    }catch{if(!res.destroyed)return json(400,{error:'INVALID_RELEASE_INPUT'});}
    finally{releaseBusy=false;}
    return;
   }
    if(missionDemoAction!==null){const r=missionDemo.handle(missionDemoAction,body);return json(r.status,r.body);}
    if(req.url==='/api/status'){
     if(controlPlane===null)return json(503,{error:'CONTROL_PLANE_DISABLED'});
     if(!exact(body,[]))return json(400,{error:'INVALID_STATUS_REQUEST'});
     return json(200,controlPlane.status());
    }
   if(account){const result=await account.handle(req.url,body);return json(result.status,result.body);}
   if(req.url.startsWith('/api/memory/')){
    if(!memory)return json(503,{error:'LOCAL_MEMORY_DISABLED'});
    if(req.url==='/api/memory/list'&&exact(body,[]))return json(200,{records:memory.list()});
    if(req.url==='/api/memory/search'&&exact(body,['query']))return json(200,{records:memory.search(body.query,20)});
    if(req.url==='/api/memory/rank'&&exact(body,['query']))return json(200,{matches:rankMemory(memory,body.query)});
    if(req.url==='/api/memory/related'&&exact(body,['id','revision']))return json(200,{matches:relatedMemory(memory,body.id,body.revision)});
    if(req.url==='/api/memory/save'&&exact(body,['kind','title','body']))return json(200,{record:memory.save(body)});
    if(req.url==='/api/memory/remove'&&exact(body,['id','revision']))return json(200,{removed:memory.remove(body.id,body.revision)});
    return json(400,{error:'INVALID_MEMORY_REQUEST'});
   }
   if(planning)return json(409,{error:'PLANNER_BUSY'});
   if(specialistRoutes.includes(req.url)){try{return json(200,await specialists.handle(req.url.slice('/api/specialists/'.length),body));}catch(e){const safe=['SPECIALIST_BROWSER_APPROVAL','SPECIALIST_BROWSER_INACTIVE','SPECIALIST_BROWSER_BUSY','SPECIALIST_BROWSER_REQUEST','DURABLE_KNOWLEDGE_BUSY','DURABLE_KNOWLEDGE_OWNER_LIVE','DURABLE_KNOWLEDGE_INACTIVE','DURABLE_SPECIALIST_PREVIEW_CHANGED','DURABLE_KNOWLEDGE_EVENT_CONFLICT','DURABLE_KNOWLEDGE_CAPACITY','CONTEXT_STALE','CONTEXT_WITHHELD'];return json(400,{error:safe.includes(e.message)?e.message:'SPECIALIST_REQUEST_DENIED'});}}
   if(engineeringRoutes.includes(req.url))return json(200,await engineering.handle(req.url,body));
   if(operationRoutes.includes(req.url))return json(200,await operations.handle(req.url,body));
   if(req.url==='/api/missions'||req.url==='/api/mission/view'||req.url==='/api/mission/ask'||req.url==='/api/re-engagements'){
    if(!missionConsole)return json(503,{error:'MISSION_CONSOLE_DISABLED'});
    // The console refuses rather than half-answers, so the refusals are the
    // answer: they are named, not flattened into a generic failure.
    const safe=['INVALID_CONSOLE_REQUEST','CONSOLE_CHAIN_INVALID','CONSOLE_MISSION_UNKNOWN','CONSOLE_AMBIGUOUS','EXPLANATION_CHAIN_INVALID','EXPLANATION_GROUND_MISSING','EXPLANATION_GROUND_HASH_UNKNOWN','EXPLANATION_GROUND_AFTER_DECISION','DECISION_UNKNOWN','DECISION_AMBIGUOUS','INVALID_EXPLANATION_REQUEST','INVALID_EXPLANATION_REF','STALE_MANDATE_TAMPERED','STALE_MANDATE_CHAIN_INVALID','STALE_MANDATE_CLOSED'];
    try{
     if(req.url==='/api/missions'){
      if(!exact(body,[]))return json(400,{error:'INVALID_CONSOLE_REQUEST'});
      return json(200,{missions:missionConsole.missions()});
     }
     if(req.url==='/api/mission/view'){
      if(!exact(body,['missionId']))return json(400,{error:'INVALID_CONSOLE_REQUEST'});
      return json(200,missionConsole.view({missionId:body.missionId}));
     }
     if(req.url==='/api/re-engagements'){
      if(!exact(body,[]))return json(400,{error:'INVALID_CONSOLE_REQUEST'});
      return json(200,missionConsole.waiting());
     }
      if(!exact(body,['missionId','decisionId','question']))return json(400,{error:'INVALID_CONSOLE_REQUEST'});
      return json(200,missionConsole.ask({missionId:body.missionId,decisionId:body.decisionId,question:body.question}));
    }catch(e){return json(400,{error:safe.includes(e.message)?e.message:'MISSION_CONSOLE_REQUEST_DENIED'});}
   }
   if(req.url==='/api/chat'){
    if(!conversation)return json(503,{error:'LOCAL_MODEL_DISABLED'});
    validateChatRequest(body);
    planning=true;
    try{
     const answer=await conversation.reply(body);
     if(!res.destroyed)return json(200,answer);
    }catch{return json(502,{error:'MODEL_CHAT_FAILED'});}
    finally{planning=false;}
    return;
   }
   if(req.url==='/api/plan'){
    if(!planner)return json(503,{error:'LOCAL_MODEL_DISABLED'});
    if((!exact(body,['objective'])&&!exact(body,['objective','memoryRefs','consent']))||typeof body.objective!=='string'||!body.objective.trim()||body.objective.length>2000||!body.objective.isWellFormed())return json(400,{error:'INVALID_OBJECTIVE'});
    pending=null;
    let selected=null,withheldMemory=[];
    if(Object.hasOwn(body,'memoryRefs')){
     const picked=selectMemoryRecords(memory,body.memoryRefs,body.consent);
     selected=JSON.parse(picked.context);
     withheldMemory=picked.withheld;
    }
    planning=true;
    try{
     const proposal=await planner.plan(body.objective,selected);
     if(res.destroyed)return;
     if(proposal.status==='unsupported')return json(200,{state:'unsupported',reason:proposal.reason,executed:false});
     return json(200,{...review(proposal.mission),executed:false});
    }catch{return json(502,{error:'MODEL_PLAN_FAILED'});}
    finally{planning=false;}
   }
   if(req.url==='/api/review')return json(200,review(body));
   if(!exact(body,req.url==='/api/execute'?['reviewId','reviewHash','confirmation']:['reviewId','reviewHash']))deny('INVALID_REVIEW');
   if(!pending||body.reviewId!==pending.reviewId||body.reviewHash!==pending.reviewHash)return json(409,{error:'REVIEW_MISMATCH'});
   const now=clock();
   if(now<pending.createdAt||now-pending.createdAt>=300000){pending=null;return json(409,{error:'REVIEW_EXPIRED'});}
   if(req.url==='/api/cancel'){pending=null;return json(200,{state:'cancelled'});}
   if(body.confirmation!=='APPROVE '+pending.reviewHash)return json(403,{error:'APPROVAL_REQUIRED'});
   const mission=pending.mission;pending=null;
   const runtime=createMissionRuntime({clock});
   const grant=runtime.approve(context,mission);
   const result=runtime.execute(context,grant.grantId,mission);
   return json(200,{state:'completed',result});
  }catch(e){
   const allowed=['PIPELINE_JOURNAL_LOCKED','PIPELINE_JOURNAL_STALE','PIPELINE_JOURNAL_LIMIT','PIPELINE_JOURNAL_CORRUPT','PIPELINE_JOURNAL_FAULT','PIPELINE_LOCKED','INVALID_ENGINEERING_PIPELINE','PIPELINE_ASSERTIONS_REQUIRED','PIPELINE_DEPENDENCY_CYCLE','PIPELINE_SCOPE_DENIED','PIPELINE_RUN_DENIED','PIPELINE_RUN_INACTIVE','PIPELINE_APPROVAL_REQUIRED','PIPELINE_EVENT_CONFLICT','PIPELINE_CAPACITY','PIPELINE_BUSY','REGISTRY_LOCKED','REGISTRY_INVALID_REQUEST','REGISTRY_INVALID_PROJECT','REGISTRY_RELEASE_NOT_FOUND','REGISTRY_SCOPE_DENIED','REGISTRY_APPROVAL_REQUIRED','REGISTRY_STALE_HEAD','REGISTRY_LINEAGE_MISMATCH','REGISTRY_EVENT_CONFLICT','REGISTRY_CAPACITY','REGISTRY_INVALID_CHECKPOINT','REGISTRY_CHECKPOINT_MISMATCH','REGISTRY_RESTORE_TARGET_EXISTS','REGISTRY_PACKAGE_LIMIT','REGISTRY_CORRUPT','INVALID_PROJECT_RELEASE','PROJECT_RELEASE_LIMIT','PROJECT_SCOPE_DENIED','PROJECT_RUN_DENIED','PROJECT_EVENT_CONFLICT','PROJECT_RELEASE_CAPACITY','PROJECT_APPROVAL_REQUIRED','PROJECT_RUN_INACTIVE','PROJECT_RELEASE_BLOCKED','PROJECT_PACKAGE_SOURCE_MISMATCH','PROJECT_PACKAGE_EVIDENCE_MISMATCH','PROJECT_PACKAGE_DIGEST_MISMATCH','INVALID_UPGRADE','UPGRADE_VERSION_GAP','UPGRADE_LINEAGE_MISMATCH','INVALID_MIGRATION','MIGRATION_DESTRUCTIVE_OR_UNSUPPORTED','MIGRATION_NO_CHANGE','MIGRATION_DEFAULT_REQUIRED','MIGRATION_DATA_LOSS','MIGRATION_APPROVAL_REQUIRED','MIGRATION_RUN_INACTIVE','MIGRATION_CAPACITY','MIGRATION_EVENT_CONFLICT','MIGRATION_SCOPE_DENIED','ENGINEERING_EXPORT_UNSUPPORTED','INVALID_RELATIONAL_APP','INVALID_SCHEMA_SPEC','RELATIONAL_APPROVAL_REQUIRED','RELATIONAL_RUN_INACTIVE','RELATIONAL_BUSY','RELATIONAL_CAPACITY','RELATIONAL_EVENT_CONFLICT','RELATIONAL_SCOPE_DENIED','APP_PACKAGE_INVALID','APP_PACKAGE_LIMIT','APP_PACKAGE_NOT_READY','APP_PACKAGE_APPROVAL_REQUIRED','APP_PACKAGE_SOURCE_MISMATCH','APP_PACKAGE_RECEIPT_INVALID','APP_PACKAGE_DIGEST_MISMATCH','ENGINEERING_DISABLED','ENGINEERING_CLOSED','ENGINEERING_REVIEW_PENDING','ENGINEERING_REQUEST_INVALID','ENGINEERING_RECEIPT_INVALID','APP_RUN_INACTIVE','APP_RUN_DENIED','APP_APPROVAL_REQUIRED','APP_BUSY','APP_CAPACITY','APP_EVENT_CONFLICT','APP_SCOPE_DENIED','INVALID_CRUD_APP','CYCLE_STORE_DISABLED','CYCLE_INACTIVE','CYCLE_APPROVAL_REQUIRED','CYCLE_REVIEW_PENDING','CYCLE_EVENT_CONFLICT','CYCLE_CAPACITY','CYCLE_REVIEW_EXPIRED','CYCLE_RESULT_INTEGRITY','CYCLE_RECORD_INTEGRITY','JSON_COMPLEXITY_LIMIT','JSON_KEY_DENIED','INVALID_MISSION','INVALID_TASK','TOOL_DENIED','INVALID_INPUT','INVALID_REVIEW','BODY_TOO_LARGE','INVALID_MEMORY','MEMORY_CAPACITY','MEMORY_CONFLICT','MEMORY_NOT_FOUND','INVALID_MEMORY_ID','INVALID_REVISION','INVALID_MEMORY_QUERY','MEMORY_CONSENT_REQUIRED','LOCAL_MEMORY_DISABLED','INVALID_CONTEXT_REFERENCE','CONTEXT_STALE','CONTEXT_WITHHELD','CONTEXT_TOO_LARGE','INVALID_CONTEXT','INVALID_CHAT_REQUEST','CHAT_HISTORY_CONSENT_REQUIRED','INVALID_CHAT_HISTORY','CHAT_HISTORY_TOO_LARGE'];
   return json(400,{error:allowed.includes(e.message)?e.message:'INVALID_REQUEST'});
  }
 });
 server.maxConnections=16;
 try{
  if(specialistPath!==null)specialists=createSpecialistBrowser({path:specialistPath,memoryStore,clock});
  if(missionDemoPath!==null)missionDemo=openMissionDemo(missionDemoPath,clock);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
 }catch(e){await specialists?.close();missionDemo?.close();await engineering?.close();await operations?.close();throw e;}
 host='127.0.0.1:'+server.address().port;origin='http://'+host;
 let closing=null;
 return {origin,close:()=>closing??=(async()=>{await new Promise((resolve,reject)=>{server.close(e=>e?reject(e):resolve());server.closeAllConnections();account?.close();});await specialists?.close();missionDemo?.close();await engineering?.close();await operations?.close();})()};
}
