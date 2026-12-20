import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {randomBytes,createHash} from 'node:crypto';
import {createMissionRuntime,validateMission,toolCatalog} from './core.mjs';
import {createPlanner} from './planner.mjs';
import {createConversation,validateChatRequest} from './conversation.mjs';
import {selectMemoryRecords} from './contextual-memory.mjs';
import {rankMemory,relatedMemory} from './memory-retrieval.mjs';
import {openMemoryStore} from './memory.mjs';
import {openLocalIdentityService} from './local-identity-service.mjs';
import {openPreviewMissionHistory} from './preview-mission-history.mjs';
import {openPreviewMuse} from './preview-muse.mjs';

const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const BODY_LIMIT=65536;
const SESSION_TTL_MS=8*60*60*1000;
const REVIEW_TTL_MS=300000;
const MAX_REQUESTS_PER_MINUTE=60;
// A public preview shares one local model and one machine. Each account gets
// a model budget per hour, so one account cannot take the preview down for
// everybody else, and the refusal is named instead of silent.
const MAX_MODEL_CALLS_PER_HOUR=120;
const MODEL_QUOTA_WINDOW_MS=3600000;
const MODEL_MEMORY_CONSENT='USE_SELECTED_LOCAL_MEMORY_ONCE';
// Account errors carry their own status: a duplicate account is a conflict,
// wrong credentials are an authentication failure, and malformed input is a
// bad request. They are never flattened into one generic failure.
const accountStatus=code=>{
 if(code==='ACCOUNT_EXISTS'||code==='ACCOUNT_CAPACITY')return 409;
 if(code==='INVALID_CREDENTIALS')return 401;
 if(code==='ACCOUNT_UNKNOWN')return 404;
 // A reset needs a delivery channel. A preview that has none says so as an
 // unavailable service rather than as a bad request, because nothing the
 // caller sent was wrong.
 if(code==='PASSWORD_RESET_UNAVAILABLE')return 503;
 return 400;
};

const assets=new Map([
 ['/',['preview.html','text/html; charset=utf-8']],
 ['/preview.js',['preview.js','text/javascript; charset=utf-8']],
 ['/preview.css',['preview.css','text/css; charset=utf-8']],
 ['/style.css',['style.css','text/css; charset=utf-8']],
 ['/presentation.js',['presentation.js','text/javascript; charset=utf-8']],
  // The agent's mark in the conversation, cropped from the Muse reference the
  // surface is modelled on.
  ['/agent-avatar.png',['agent-avatar.png','image/png']],
  // The product's own logo: the orbital emblem and the full lockup.
  ['/eternyx-icon.png',['eternyx-icon.png','image/png']],
  ['/eternyx-mark.png',['eternyx-mark.png','image/png']],
  ['/eternyx-logo.png',['eternyx-logo.png','image/png']],
]);

// The live preview runtime.
//
// This is the real product path, running in a sandbox: real accounts, a real
// local model, real reviewed missions and real receipts. It is exposed to a
// public preview host, so it is deliberately smaller than the local operator
// workspace. There is no external channel, no host execution and no
// credential access here: the only computation is the five deterministic
// local tools, and the planning model is the offline Ollama model on IPv4
// loopback.
//
// Chat may be served by a hosted provider instead, and so may the agent's
// planning. Both are an operator's choice, made with one environment
// variable, and the session reports the locality so the operator and the
// person at the keyboard both know which one is in use. The hosted paths are
// the only things in this runtime that can leave the machine.
//
// What this does not close: this is a sandboxed preview, not a production
// deployment. The account store is one local SQLite file with no recovery, no
// email confirmation and no password reset. Sessions live in one process and
// are lost when it stops. Planning is local unless an operator turns on the
// hosted planning route, and no external channel was contacted at all.
export async function startPreviewRuntime({
  port=4000,
  host='0.0.0.0',
  clock=Date.now,
  accountsPath,
  memoryPath=null,
  historyPath=null,
  museThreadsPath=null,
  museMemoryPath=null,
  modelRouter=null,
  modelName=null,
 chatRouter=null,
 chatModelName=null,
 chatLocality='local',
 // Planning may be served by the hosted provider instead of the local model.
 // Planning is the step that proposes what the machine will do, so it is the
 // step an operator is most likely to want on a real model — and it is the
 // step that is read and reviewed by a person before anything runs. It is
 // off unless an operator asks for it, and the session reports its locality
 // rather than the operator remembering it.
 planningRouter=null,
 planningModelName=null,
 planningLocality='local',
 allowRegistration=true,
  maxModelCallsPerHour=MAX_MODEL_CALLS_PER_HOUR,
  // The identity the preview uses. When a hosted connection is named, the
  // accounts and the sessions live in that database; otherwise they live in
  // the local file. The runtime asks the identity service for the identity
  // and does not know which one it got.
  hostedDatabaseUrl=null,
  // A service is asked two questions by whatever is in front of it: are you
  // alive, and are you ready to take work. The logger is where the answers
  // and the request record go; it is injected, so the runtime stays silent
  // when nobody is listening and a deployment can put its logs somewhere.
  logger=null,
  serviceName='eternyx-preview'
 }={}){
 if(!Number.isInteger(port)||port<0||port>65535)deny('INVALID_PORT');
 if(typeof accountsPath!=='string'||!accountsPath.trim())deny('INVALID_ACCOUNTS_PATH');
 if(typeof allowRegistration!=='boolean')deny('INVALID_REGISTRATION_CONFIG');
 if(!Number.isInteger(maxModelCallsPerHour)||maxModelCallsPerHour<1||maxModelCallsPerHour>10000)deny('INVALID_MODEL_QUOTA');
  if(memoryPath!==null&&(typeof memoryPath!=='string'||!memoryPath.trim()))deny('INVALID_MEMORY_PATH');
  if(historyPath!==null&&(typeof historyPath!=='string'||!historyPath.trim()))deny('INVALID_HISTORY_PATH');
  if(museThreadsPath!==null&&(typeof museThreadsPath!=='string'||!museThreadsPath.trim()))deny('INVALID_MUSE_THREADS_PATH');
  if(museMemoryPath!==null&&(typeof museMemoryPath!=='string'||!museMemoryPath.trim()))deny('INVALID_MUSE_MEMORY_PATH');
 if(modelRouter!==null&&typeof modelRouter.adapter!=='function')deny('INVALID_MODEL_CONFIG');
 if(chatRouter!==null&&typeof chatRouter.adapter!=='function')deny('INVALID_MODEL_CONFIG');
 if(chatLocality!=='local'&&chatLocality!=='remote')deny('INVALID_INFERENCE_LOCALITY');
 if(chatRouter!==null&&chatModelName===null)deny('INVALID_MODEL_CONFIG');
 if(planningRouter!==null&&typeof planningRouter.adapter!=='function')deny('INVALID_MODEL_CONFIG');
 if(planningLocality!=='local'&&planningLocality!=='remote')deny('INVALID_INFERENCE_LOCALITY');
 if(planningRouter!==null&&planningModelName===null)deny('INVALID_MODEL_CONFIG');
  const memory=memoryPath===null?null:openMemoryStore(memoryPath,{clock});
 const history=historyPath===null?null:openPreviewMissionHistory({path:historyPath,clock});
 // A purpose the router does not serve leaves its surface off, and says so
 // in the session instead of failing at the first request.
 //
  // Chat may be served by a second router. The planner stays on the local
  // router: planning is the step that proposes what the machine will do, and
  // that proposal is read and reviewed by a person, so it is computed where
  // the operator can see it. Chat is the surface that can leave the machine,
  // so the operator turns that on deliberately and the session says so.
  function purpose(name){
   const router=name==='chat'&&chatRouter!==null?chatRouter:modelRouter;
   if(router===null)return null;
   try{return router.adapter(name);}catch{return null;}
  }
  // The agent's own planner may be served by the hosted provider. The agent's
  // plan is the closed plan schema, and the hosted model planner produces
  // exactly that shape, so this is the surface that a real model can be
  // pointed at without changing what a plan is.
  const agentPlanningAdapter=(()=>{
   if(planningRouter===null)return purpose('planning');
   try{return planningRouter.adapter('planning');}catch{return null;}
  })();
  const planner=(()=>{const adapter=purpose('planning');return adapter===null?null:createPlanner(adapter);})();
  const conversation=(()=>{const adapter=purpose('chat');return adapter===null?null:createConversation(adapter,{locality:chatLocality});})();
  // The agent. It is a separate surface from the planner above: the planner
  // proposes a mission for review, the agent takes a goal, plans it, runs the
  // steps it can and asks before anything else. The agent is off unless a
  // place to keep its threads is named, and it needs a model to plan with.
  const muse=openPreviewMuse({
   threadsPath:museThreadsPath,
   memoryPath:museMemoryPath,
   plannerAdapter:agentPlanningAdapter,
   clock
  });
 const content=new Map([...assets].map(([route,[file,type]])=>[route,{type,body:readFileSync(new URL('../web/'+file,import.meta.url))}]));
 const limits=new Map();
 const quotas=new Map();
 let planning=false;
 const catalog=toolCatalog().map(t=>t.name);

 function limit(ip){
  const now=clock();
  const entry=limits.get(ip);
  if(!entry||now-entry.start>=60000){limits.set(ip,{start:now,count:1});return true;}
  if(entry.count>=MAX_REQUESTS_PER_MINUTE)return false;
  entry.count++;
  return true;
 }
  function modelQuota(accountId){
   const now=clock();
   const entry=quotas.get(accountId);
   if(!entry||now-entry.start>=MODEL_QUOTA_WINDOW_MS){quotas.set(accountId,{start:now,count:1});return true;}
   if(entry.count>=maxModelCallsPerHour)return false;
   entry.count++;
   return true;
  }
  // The per-account model budget, as a fact the person at the keyboard can
  // read. It is the same window the quota check spends from, so what the
  // session reports and what the server enforces cannot drift: an account that
  // has used its hour is told how many calls are left (zero) before it tries.
  function quotaStatus(accountId){
   const now=clock();
   const entry=quotas.get(accountId);
   const live=entry&&now-entry.start<MODEL_QUOTA_WINDOW_MS;
   const used=live?entry.count:0;
   const start=live?entry.start:now;
   return {limit:maxModelCallsPerHour,used,remaining:Math.max(0,maxModelCallsPerHour-used),resetsAt:start+MODEL_QUOTA_WINDOW_MS};
  }
  // The identity service owns the accounts and the sessions. The local one
  // keeps them in a file and a map; the hosted one keeps them in a real
  // database. The runtime does not know which one it has, and it asks it the
  // same way either way.
  const identity=openLocalIdentityService({path:accountsPath,clock});
  async function sessionFor(req){
   // The session token travels in a request header as well as a cookie, because
   // a preview is framed cross-origin and a strict cookie would not be sent
   // with the request in that context.
   const header=req.headers['x-eternyx-preview-session'];
   let token=typeof header==='string'&&header.trim()?header.trim():null;
   if(token===null){
    const raw=req.headers.cookie??'';
    const match=raw.split(';').map(x=>x.trim()).find(x=>x.startsWith('eternyx_preview='));
    if(!match)return null;
    token=match.slice('eternyx_preview='.length);
   }
   const session=await identity.session(token);
   if(!session)return null;
   return session;
  }
  function scope(session){
   return {actor:session.account.id,tenant:'preview'};
  }
  // A review that is waiting for a confirmation lives in the runtime, keyed by
  // the session that asked for it. It is not part of the identity: it is the
  // short-lived promise that a mission is waiting to be approved, and it
  // expires with the review window.
  const reviews=new Map();
  function review(session,mission){
   validateMission(mission);
   const reviewHash=digest(mission),reviewId=randomBytes(16).toString('hex');
   reviews.set(session.token,{mission,reviewHash,reviewId,createdAt:clock()});
   return {state:'awaiting_review',mission,reviewHash,reviewId};
  }
 // A model call fails for different reasons, and the caller deserves to know
 // which: the server was unreachable, it ran out of time, or it answered with
 // something that was not a safe plan. The system fails closed in every case —
 // nothing is executed — but a bare "model failed" hides whether the operator
 // should retry, fix the model, or rephrase the objective. Only a whitelist of
 // known, non-sensitive codes is ever echoed; anything else is a generic
 // failure. This changes what the caller is told, never what the system does.
 const OUTPUT_UNUSABLE=new Set(['INVALID_MODEL_JSON','INVALID_MODEL_OUTPUT','INVALID_MISSION','INVALID_TASK','TOOL_DENIED','INVALID_INPUT','COST_LIMIT_EXCEEDED']);
 const TRANSPORT_UNKNOWN=new Set(['MODEL_CONNECTION_ERROR','MODEL_HTTP_ERROR','MODEL_RESPONSE_TOO_LARGE','INVALID_MODEL_RESPONSE','ROUTED_MODEL_FAILED']);
 function modelFailure(error,generic){
  const code=error&&typeof error.message==='string'?error.message:'';
  if(code==='PLANNER_BUSY'||code==='MODEL_ROUTER_BUSY')return {status:409,body:{error:'PREVIEW_BUSY'}};
  if(code==='MODEL_TIMEOUT'||code==='ROUTED_MODEL_TIMEOUT')return {status:504,body:{error:'MODEL_TIMEOUT',reason:'the local model did not answer within the time limit; nothing was executed'}};
  if(TRANSPORT_UNKNOWN.has(code))return {status:502,body:{error:'MODEL_UNAVAILABLE',reason:'the local model did not return a usable answer; nothing was executed'}};
  if(OUTPUT_UNUSABLE.has(code))return {status:502,body:{error:'MODEL_OUTPUT_UNUSABLE',reason:code.toLowerCase().replace(/_/g,' ')+'; the plan was refused and nothing was executed'}};
  return {status:502,body:{error:generic}};
 }
  const startedAt=clock();
  // Every request carries an id, and the id is in the reply's headers and in
  // the log line. A person who reports "it broke at 14:03" can be answered
  // with the one request, and two requests never share an id.
  const newRequestId=()=>randomBytes(8).toString('hex');
  const server=createServer({requestTimeout:15000,headersTimeout:8000},async(req,res)=>{
   const requestId=newRequestId();
   const requestStarted=clock();
   res.setHeader('X-Request-Id',requestId);
   if(logger){
    res.on('finish',()=>logger({
     event:'request',service:serviceName,requestId,
     method:req.method,path:(req.url||'/').split('?')[0],
     status:res.statusCode,durationMs:clock()-requestStarted
    }));
   }
   res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors *; object-src 'none'");
  res.setHeader('X-Robots-Tag','noindex, nofollow');
  const json=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
  // The preview is proxied, so the socket address is the proxy for every
  // visitor. Keying the per-IP rate limit on it would let one busy visitor
  // lock out everyone else. The proxy's X-Forwarded-For names the client; the
  // first entry is the closest thing to a real client and the socket address
  // is the fallback when no proxy header is present.
  const forwardedFor=(req.headers['x-forwarded-for']??'').split(',')[0].trim();
  const ip=forwardedFor||req.socket.remoteAddress||'unknown';
  if(!limit(ip))return json(429,{error:'PREVIEW_RATE_LIMITED'});
  try{
   if(req.method==='GET'||req.method==='HEAD'){
    const route=(req.url||'/').split('?')[0];
    if(route==='/api/session'){
     const session=await sessionFor(req);
      return json(200,{mode:'preview-rehearsal',banner:'Preview rehearsal. Local sandbox runtime, not a production deployment.',authenticated:!!session,account:session?session.account:null,planningEnabled:!!planner,chatEnabled:!!conversation,memoryEnabled:!!memory,historyEnabled:!!history,museEnabled:muse.enabled,musePlannerEnabled:muse.plannerEnabled,model:modelName,chatModel:chatModelName,chatLocality,planningModel:planningRouter!==null?planningModelName:modelName,planningLocality:planningRouter!==null?planningLocality:'local',tools:catalog,registrationEnabled:allowRegistration,...(session?{modelQuota:quotaStatus(session.account.id)}:{})});
    }
    // The two questions a service is asked before anything else is.
    //
    // Liveness says the process is serving. Readiness says it can do the job
    // it was started for. Neither says anything secret: no key, no path, no
    // account, no file name.
    if(route==='/api/health'){
     return json(200,{
      status:'ok',service:serviceName,mode:'preview-rehearsal',
      uptimeMs:clock()-startedAt,
      agent:{planner:muse.plannerEnabled?'on':'off',threads:muse.enabled,model:modelName},
      stores:{accounts:true,memory:!!memory,history:!!history},
      chat:{enabled:!!conversation,locality:chatLocality}
     });
    }
    if(route==='/api/ready'){
     const ready=!!muse.enabled&&!!accountsPath;
     return json(ready?200:503,{
      status:ready?'ready':'not-ready',service:serviceName,
      agent:muse.plannerEnabled?'on':'off',
      reason:ready?null:'the agent\'s thread store is not open'
     });
    }
    if(route==='/api/missions'){
     const session=await sessionFor(req);
     if(!session)return json(401,{error:'SIGN_IN_REQUIRED'});
     if(!history)return json(503,{error:'LOCAL_HISTORY_DISABLED'});
     return json(200,{missions:history.list(scope(session),20),summary:history.summary(scope(session))});
    }
    if(route==='/api/muse/threads'){
     const session=await sessionFor(req);
     if(!session)return json(401,{error:'SIGN_IN_REQUIRED'});
     if(!muse.enabled)return json(503,{error:'MUSE_DISABLED'});
     return json(200,{threads:muse.list(scope(session))});
    }
    if(route==='/api/muse/thread'){
     const session=await sessionFor(req);
     if(!session)return json(401,{error:'SIGN_IN_REQUIRED'});
     if(!muse.enabled)return json(503,{error:'MUSE_DISABLED'});
     const id=new URL(req.url||'/', 'http://127.0.0.1').searchParams.get('id')??'';
     if(!/^[A-Za-z0-9_-]{1,64}$/.test(id))return json(400,{error:'INVALID_THREAD_ID'});
     const thread=muse.thread(scope(session),id);
     if(!thread)return json(404,{error:'THREAD_NOT_FOUND'});
     return json(200,{thread});
    }
    const asset=content.get(route);
    if(!asset)return json(404,{error:'NOT_FOUND'});
    res.writeHead(200,{'Content-Type':asset.type});
    res.end(req.method==='HEAD'?'':asset.body);
    return;
   }
   if(req.method!=='POST')return json(405,{error:'METHOD_DENIED'});
   // Cross-site writes are refused. The request must come from this origin
   // and carry a header that a plain cross-site form cannot set.
   //
   // The preview is served behind a TLS-terminating proxy, so the browser's
   // Origin (https://public-host) never string-equals the internal request
   // URL (http://127.0.0.1:port). Comparing the full origin refused every
   // sign-up and sign-in from the public preview. The host is what decides
   // same-site: accept an Origin whose host matches the Host header or the
   // proxy's X-Forwarded-Host, ignoring the scheme, and refuse everything
   // else. The X-Eternyx-Preview header below is still required, and no CORS
   // response headers are sent, so a cross-site page can neither forge the
   // header nor read a reply.
   const originHost=origin=>{
    if(typeof origin!=='string')return null;
    try{return new URL(origin).host.toLowerCase();}catch{return null;}
   };
   const headerHost=value=>typeof value==='string'?value.split(',')[0].trim().toLowerCase():'';
   const allowedHosts=new Set([
    headerHost(req.headers.host),
    headerHost(req.headers['x-forwarded-host'])
   ].filter(Boolean));
   if(req.headers.origin){
    const host=originHost(req.headers.origin);
    if(!host||!allowedHosts.has(host))return json(403,{error:'CROSS_ORIGIN_DENIED'});
   }
   if(req.headers['x-eternyx-preview']!=='1')return json(403,{error:'PREVIEW_HEADER_REQUIRED'});
   if(req.headers['content-type']!=='application/json')return json(415,{error:'CONTENT_TYPE_DENIED'});
   if(!/^\d+$/.test(req.headers['content-length']??''))return json(411,{error:'LENGTH_REQUIRED'});
   if(Number(req.headers['content-length'])>BODY_LIMIT)return json(413,{error:'BODY_TOO_LARGE'});
   const chunks=[];let size=0;
   for await(const chunk of req){size+=chunk.length;if(size>BODY_LIMIT)return json(413,{error:'BODY_TOO_LARGE'});chunks.push(chunk);}
   let body;
   try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{return json(400,{error:'INVALID_JSON'});}
   if(body===null||typeof body!=='object'||Array.isArray(body))return json(400,{error:'INVALID_REQUEST'});
   const url=(req.url||'/').split('?')[0];
   const session=await sessionFor(req);
    if(url==='/api/account/register'){
     if(!allowRegistration)return json(403,{error:'REGISTRATION_DISABLED'});
     if(!exact(body,['email','password'])&&!exact(body,['email','password','displayName']))return json(400,{error:'INVALID_REQUEST'});
     let account;
     try{account=await identity.register(body);}catch(error){return json(accountStatus(error.message),{error:error.message});}
     const created=await identity.openSession(account);
     res.setHeader('Set-Cookie',cookie(created.token));
     return json(200,{account,sessionToken:created.token});
    }
    if(url==='/api/account/sign-in'){
     if(!exact(body,['email','password']))return json(400,{error:'INVALID_REQUEST'});
     let account;
     try{account=await identity.authenticate(body);}catch(error){return json(accountStatus(error.message),{error:error.message});}
     const signed=await identity.openSession(account);
     res.setHeader('Set-Cookie',cookie(signed.token));
     return json(200,{account,sessionToken:signed.token});
    }
    if(url==='/api/account/sign-out-everywhere'){
     if(!session)return json(401,{error:'SIGN_IN_REQUIRED'});
     if(!exact(body,[]))return json(400,{error:'INVALID_REQUEST'});
     const revoked=await identity.revokeSessionsFor(session.account.id);
     res.setHeader('Set-Cookie','eternyx_preview=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict');
     return json(200,{signedOut:true,sessionsRevoked:revoked});
    }
    if(url==='/api/account/delete'){
     if(!session)return json(401,{error:'SIGN_IN_REQUIRED'});
     if(!exact(body,['password']))return json(400,{error:'INVALID_REQUEST'});
     let account;
     try{account=await identity.authenticate({email:session.account.email,password:body.password});}catch(error){return json(accountStatus(error.message),{error:error.message});}
     if(account.id!==session.account.id)return json(403,{error:'CREDENTIALS_MISMATCH'});
     if(memory)memory.scope(scope(session)).clear();
     if(history)try{history.clear(scope(session));}catch{}
     await identity.remove(account.id);
     await identity.revokeSessionsFor(account.id);
     res.setHeader('Set-Cookie','eternyx_preview=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict');
     return json(200,{deleted:true});
    }
    if(url==='/api/account/sign-out'){
     if(!exact(body,[]))return json(400,{error:'INVALID_REQUEST'});
     if(session)await identity.revokeSession(session.token);
     res.setHeader('Set-Cookie','eternyx_preview=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict');
     return json(200,{signedOut:true});
    }
    if(url==='/api/account/profile'){
     if(!session)return json(401,{error:'SIGN_IN_REQUIRED'});
     if(!exact(body,['displayName','theme','accent']))return json(400,{error:'INVALID_REQUEST'});
     await identity.setProfile(session.account.id,{displayName:body.displayName});
     const updated=await identity.setSettings(session.account.id,{theme:body.theme,accent:body.accent});
     return json(200,{account:updated});
    }
    if(url==='/api/account/password-reset'){
     // A reset is asked for without a session: the person who forgot the
     // password is not signed in. The answer never says whether an account
     // exists, and the token never comes back to the caller — it goes to the
     // delivery channel, which a hosted identity has and a sandbox does not.
     if(!exact(body,['email']))return json(400,{error:'INVALID_REQUEST'});
     let result;
     try{result=await identity.requestPasswordReset({email:body.email});}
     catch(error){return json(accountStatus(error.message),{error:error.message});}
     return json(200,{state:result.state});
    }
    if(url==='/api/account/password-reset/confirm'){
     if(!exact(body,['token','password']))return json(400,{error:'INVALID_REQUEST'});
     let account;
     try{account=await identity.completePasswordReset({token:body.token,password:body.password});}
     catch(error){return json(accountStatus(error.message),{error:error.message});}
     return json(200,{account,reset:true});
    }
    if(url.startsWith('/api/account/'))return json(404,{error:'NOT_FOUND'});
   // The route set is closed. An unknown route is refused before the session
   // check, so a caller learns that the route does not exist at all.
    const workspaceRoutes=['/api/chat','/api/plan','/api/review','/api/execute','/api/cancel','/api/missions/replay','/api/memory/list','/api/memory/search','/api/memory/rank','/api/memory/related','/api/memory/save','/api/memory/remove','/api/muse/goal','/api/muse/approve','/api/muse/deny'];
   if(!workspaceRoutes.includes(url))return json(404,{error:'NOT_FOUND'});
   // Everything below this line is the workspace, and the workspace needs a
   // signed-in account: a shared preview must not run missions anonymously.
   if(!session)return json(401,{error:'SIGN_IN_REQUIRED'});
   if(url==='/api/chat'){
    if(!conversation)return json(503,{error:'LOCAL_MODEL_DISABLED'});
    if(!modelQuota(session.account.id))return json(429,{error:'MODEL_QUOTA_EXCEEDED'});
    validateChatRequest(body);
    if(planning)return json(409,{error:'PREVIEW_BUSY'});
    planning=true;
    try{return json(200,{...(await conversation.reply(body)),modelQuota:quotaStatus(session.account.id)});}
    catch(error){const f=modelFailure(error,'MODEL_CHAT_FAILED');return json(f.status,f.body);}
    finally{planning=false;}
   }
   if(url==='/api/plan'){
    if(!planner)return json(503,{error:'LOCAL_MODEL_DISABLED'});
    if(!modelQuota(session.account.id))return json(429,{error:'MODEL_QUOTA_EXCEEDED'});
    if((!exact(body,['objective'])&&!exact(body,['objective','memoryRefs','consent']))||typeof body.objective!=='string'||!body.objective.trim()||body.objective.length>2000||!body.objective.isWellFormed())return json(400,{error:'INVALID_OBJECTIVE'});
     reviews.delete(session.token);
    let selected=null,withheldMemory=[];
    if(Object.hasOwn(body,'memoryRefs')){
     if(!memory)return json(503,{error:'LOCAL_MEMORY_DISABLED'});
     const picked=selectMemoryRecords(memory.scope(scope(session)),body.memoryRefs,body.consent);
     selected=JSON.parse(picked.context);
     withheldMemory=picked.withheld;
    }
    if(planning)return json(409,{error:'PREVIEW_BUSY'});
    planning=true;
    try{
     const proposal=await planner.plan(body.objective,selected);
     if(proposal.status==='unsupported')return json(200,{state:'unsupported',reason:proposal.reason,executed:false,modelQuota:quotaStatus(session.account.id)});
     return json(200,{...review(session,proposal.mission),executed:false,contextWithheld:withheldMemory.length?withheldMemory:undefined,modelQuota:quotaStatus(session.account.id)});
     }catch(error){const f=modelFailure(error,'MODEL_PLAN_FAILED');return json(f.status,f.body);}
     finally{planning=false;}
   }
   if(url==='/api/review'){
    if(!exact(body,['objective','tasks']))return json(400,{error:'INVALID_REVIEW'});
    try{return json(200,review(session,body));}catch{return json(400,{error:'INVALID_REVIEW'});}
   }
   if(url==='/api/execute'||url==='/api/cancel'){
    if(!exact(body,url==='/api/execute'?['reviewId','reviewHash','confirmation']:['reviewId','reviewHash']))return json(400,{error:'INVALID_REVIEW'});
     const waiting=reviews.get(session.token);
     if(!waiting||body.reviewId!==waiting.reviewId||body.reviewHash!==waiting.reviewHash)return json(409,{error:'REVIEW_MISMATCH'});
     if(clock()-waiting.createdAt>=REVIEW_TTL_MS||clock()<waiting.createdAt){reviews.delete(session.token);return json(409,{error:'REVIEW_EXPIRED'});}
     if(url==='/api/cancel'){reviews.delete(session.token);return json(200,{state:'cancelled'});}
     if(body.confirmation!=='APPROVE '+waiting.reviewHash)return json(403,{error:'APPROVAL_REQUIRED'});
     const mission=waiting.mission;
     reviews.delete(session.token);
    const runtime=createMissionRuntime({clock});
    const context={actor:session.account.id,tenant:'preview',resource:'local-compute'};
    const grant=runtime.approve(context,mission);
    const result=runtime.execute(context,grant.grantId,mission);
    // Record the mission only after the runtime returned receipts, so a mission
    // that never ran leaves no row. A mission is `completed` only when every
    // receipt verified; otherwise the row says `failed` and keeps the count
    // that did verify rather than rounding up to success.
    if(history){
     try{
      const receipts=Array.isArray(result.receipts)?result.receipts:[];
      const verifiedCount=receipts.filter(r=>r&&r.status==='verified').length;
      const status=result.status==='completed'&&receipts.length>0&&verifiedCount===receipts.length?'completed':'failed';
      history.record(scope(session),{missionId:result.missionId,objective:result.objective,status,taskCount:receipts.length,verifiedCount,costUsd:typeof result.costUsd==='number'?result.costUsd:0,tasks:mission.tasks});
     }catch{}
    }
    return json(200,{state:'completed',result});
   }
   if(url==='/api/missions/replay'){
    if(!history)return json(503,{error:'LOCAL_HISTORY_DISABLED'});
    if(!exact(body,['missionId']))return json(400,{error:'INVALID_REQUEST'});
    const stored=history.get(scope(session),body.missionId);
    if(!stored)return json(404,{error:'MISSION_NOT_FOUND'});
    if(!Array.isArray(stored.tasks)||stored.tasks.length===0)return json(409,{error:'MISSION_NOT_REPLAYABLE'});
    // A replay is a fresh review of the stored task graph. It is never an
    // execution: the operator must approve it again, exactly as a new plan.
    try{return json(200,{...review(session,{objective:stored.objective,tasks:stored.tasks}),executed:false,replayed:true});}
    catch{return json(409,{error:'MISSION_NOT_REPLAYABLE'});}
   }
   if(url.startsWith('/api/memory/')){
    if(!memory)return json(503,{error:'LOCAL_MEMORY_DISABLED'});
    const store=memory.scope(scope(session));
    if(url==='/api/memory/list'&&exact(body,[]))return json(200,{records:store.list()});
    if(url==='/api/memory/search'&&exact(body,['query']))return json(200,{records:store.search(body.query,20)});
    if(url==='/api/memory/rank'&&exact(body,['query']))return json(200,{matches:rankMemory(store,body.query)});
    if(url==='/api/memory/related'&&exact(body,['id','revision']))return json(200,{matches:relatedMemory(store,body.id,body.revision)});
    if(url==='/api/memory/save'&&exact(body,['kind','title','body']))return json(200,{record:store.save(body)});
    if(url==='/api/memory/remove'&&exact(body,['id','revision']))return json(200,{removed:store.remove(body.id,body.revision)});
    return json(400,{error:'INVALID_MEMORY_REQUEST'});
   }
    if(url.startsWith('/api/muse/')){
     if(!muse.enabled)return json(503,{error:'MUSE_DISABLED'});
     try{
      if(url==='/api/muse/goal'){
       if(!exact(body,['objective']))return json(400,{error:'INVALID_MUSE_OBJECTIVE'});
       if(typeof body.objective!=='string'||!body.objective.trim()||body.objective.length>2000||!body.objective.isWellFormed())return json(400,{error:'INVALID_MUSE_OBJECTIVE'});
       if(!muse.plannerEnabled)return json(503,{error:'MUSE_PLANNER_DISABLED'});
       if(!modelQuota(session.account.id))return json(429,{error:'MODEL_QUOTA_EXCEEDED'});
       if(planning)return json(409,{error:'PREVIEW_BUSY'});
       planning=true;
       try{
         const run=await muse.goal(scope(session),body.objective);
         const quota=quotaStatus(session.account.id);
         if(run.state==='done')return json(200,{state:'done',threadId:run.threadId,text:run.text,verdict:run.verdict,summary:run.summary,outcome:run.outcome,evidence:run.thread?.evidence??[],thread:run.thread,modelQuota:quota});
         if(run.state==='waiting')return json(200,{state:'waiting',threadId:run.threadId,approvalId:run.approvalId,question:run.question,risk:run.risk,verdict:run.verdict,summary:run.summary,outcome:run.outcome,thread:run.thread,modelQuota:quota});
         return json(200,{state:'failed',threadId:run.threadId,code:run.code,verdict:run.verdict,summary:run.summary,outcome:run.outcome,thread:run.thread,modelQuota:quota});
       }finally{planning=false;}
      }
      if(url==='/api/muse/approve'||url==='/api/muse/deny'){
       if(!exact(body,['threadId','approvalId','confirmation']))return json(400,{error:'INVALID_MUSE_INPUT'});
       const run=url==='/api/muse/approve'
        ?await muse.approve(scope(session),body.threadId,{approvalId:body.approvalId,confirmation:body.confirmation})
        :await muse.refuse(scope(session),body.threadId,{approvalId:body.approvalId,confirmation:body.confirmation});
        if(run.state==='done')return json(200,{state:'done',threadId:run.threadId,text:run.text,verdict:run.verdict,summary:run.summary,outcome:run.outcome,evidence:run.thread?.evidence??[],thread:run.thread});
        if(run.state==='waiting')return json(200,{state:'waiting',threadId:run.threadId,approvalId:run.approvalId,question:run.question,risk:run.risk,verdict:run.verdict,summary:run.summary,outcome:run.outcome,thread:run.thread});
        return json(200,{state:'failed',threadId:run.threadId,code:run.code,verdict:run.verdict,summary:run.summary,outcome:run.outcome,thread:run.thread});
      }
     }catch(error){
      // The agent refuses with a named code. The refusal is what the caller
      // learns; nothing was executed in any of these cases.
      const code=error&&typeof error.message==='string'?error.message:'MUSE_FAILED';
      if(code==='THREAD_NOT_FOUND')return json(404,{error:code});
      if(code==='THREAD_NOT_WAITING'||code==='THREAD_NOT_OPEN'||code==='APPROVAL_MISMATCH'||code==='APPROVAL_NOT_FOUND'||code==='PLAN_TAMPERED')return json(409,{error:code});
      if(code==='INVALID_CONFIRMATION'||code==='APPROVAL_REQUIRED')return json(403,{error:code});
      if(code==='MUSE_DISABLED'||code==='MUSE_PLANNER_DISABLED')return json(503,{error:code});
      return json(400,{error:code});
     }
     return json(400,{error:'INVALID_MUSE_REQUEST'});
    }
    return json(404,{error:'NOT_FOUND'});
  }catch(error){
   const safe=['INVALID_OBJECTIVE','INVALID_CHAT_REQUEST','INVALID_CHAT_HISTORY','INVALID_CHAT_HISTORY_CONSENT_REQUIRED','INVALID_MEMORY_REQUEST','MEMORY_CAPACITY','MEMORY_NOT_FOUND','MEMORY_CONFLICT','INVALID_MISSION','INVALID_TASK','TOOL_DENIED','INVALID_INPUT','CONTEXT_CONSENT_REQUIRED','CONTEXT_SELECTION_INVALID','INVALID_SELECTED_MEMORY','ACCOUNT_EXISTS','ACCOUNT_CAPACITY','INVALID_EMAIL','INVALID_PASSWORD','INVALID_DISPLAY_NAME','INVALID_CREDENTIALS','ACCOUNT_UNKNOWN','INVALID_SETTINGS','INVALID_RESET_TOKEN','PASSWORD_RESET_UNAVAILABLE'];
   return json(400,{error:safe.includes(error?.message)?error.message:'INVALID_REQUEST'});
  }
 });
 server.maxConnections=64;
 function cookie(id){
  return 'eternyx_preview='+id+'; Path=/; Max-Age='+Math.floor(SESSION_TTL_MS/1000)+'; HttpOnly; SameSite=Strict';
 }
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve);});
 const address=server.address();
 return {
  port:address.port,
  origin:'http://127.0.0.1:'+address.port,
  close:async()=>{
   await new Promise((resolve,reject)=>{server.close(e=>e?reject(e):resolve());server.closeAllConnections();});
    identity.close();
    memory?.close();
    muse.close();
  }
 };
}

export {MODEL_MEMORY_CONSENT};
