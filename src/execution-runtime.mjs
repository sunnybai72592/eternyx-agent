import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {accessSync,constants,lstatSync,realpathSync,statSync} from 'node:fs';
import {isAbsolute,join,resolve,sep} from 'node:path';
import {validateMissionContract,MICRO} from './mission-protocol.mjs';

const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&min<=v&&v<=max;
const digest=v=>createHash('sha256').update(v).digest('hex');
const scopeOK=s=>exact(s,['actor','tenant'])&&label(s.actor)&&label(s.tenant);
const same=(a,b)=>a.actor===b.actor&&a.tenant===b.tenant;
const COMMAND_FIELDS=['id','program','args','inputs','cwd','cost_micro','micro_per_kib','max_output_bytes','timeout_ms'];
const INPUT_FIELDS=['name','at','pattern','path'];
const CONTROL=/[\u0000-\u001f\u007f]/u;

const DEFAULT_BIN_DIRS=Object.freeze(['/usr/bin','/bin','/usr/local/bin']);

// A command definition is operator state, never caller state. It names the
// program, the literal arguments and the inputs a caller may fill in. The
// caller chooses an identifier and supplies bounded values; it can never
// introduce a program, an argument or a working directory.
//
// An input binds to one argument position rather than to a placeholder token
// inside the argument text. A placeholder would collide with ordinary program
// source, so a command that takes a script could not be expressed safely.
export function defineCommand(spec={}){
 const {id,program,args=[],inputs=[],cwd='.',cost_micro=0,micro_per_kib=0,max_output_bytes=65536,timeout_ms=5000}=spec;
 return Object.freeze({
  id,program,args:[...args],cwd,cost_micro,micro_per_kib,max_output_bytes,timeout_ms,
  inputs:inputs.map(i=>Object.freeze({name:i.name,at:i.at,pattern:i.pattern??null,path:i.path===true}))
 });
}

// Governed local execution. The blueprint's universal computer runtime needs a
// process boundary, and a process boundary is exactly where an agent usually
// stops being governable. Everything here is therefore decided by the
// operator before the agent runs: which programs exist, which arguments they
// accept, which directory they may work in, how long they may run, how much
// they may print and what they cost.
//
// Three properties make the difference between this and an unrestricted shell.
//
// First, there is no shell. The program is spawned directly with an argument
// vector, so a value that contains shell metacharacters is passed to the
// program as a literal character sequence and is never interpreted as a
// command. Second, the environment is constructed rather than inherited, so a
// secret in the operator's environment does not leak into the child process.
// Third, the authority is not the caller's. A verified principal must hold
// the shell capability, the mission contract must name the command, and the
// operator must confirm the exact reviewed hash before anything is spawned.
//
// The money is committed before the process starts and charged after it ends,
// and the receipt is a signed record of what actually ran.
export function createExecutionRuntime({mode='locked',authority,clock=Date.now,audit,ledger,commands,root,binDirs=DEFAULT_BIN_DIRS,timeoutMs=10000,maxBytes=262144,maxRuns=64,sandbox=null}={}){
  if(mode!=='local-rehearsal')deny('EXECUTION_RUNTIME_LOCKED');
  if(authority===undefined||typeof authority.verify!=='function')deny('EXECUTION_IDENTITY_REQUIRED');
  if(typeof clock!=='function')deny('INVALID_CLOCK');
  if(audit!==undefined&&audit!==null&&typeof audit.append!=='function')deny('INVALID_AUDIT_CONFIG');
  if(ledger!==undefined&&ledger!==null&&typeof ledger.reserve!=='function')deny('INVALID_LEDGER_CONFIG');
  if(!Array.isArray(commands)||commands.length<1||commands.length>32)deny('INVALID_EXECUTION_CONFIG');
  if(typeof root!=='string'||!isAbsolute(root)||root.includes('\0'))deny('INVALID_EXECUTION_CONFIG');
  if(!Array.isArray(binDirs)||binDirs.length<1||binDirs.length>8||!binDirs.every(d=>typeof d==='string'&&isAbsolute(d)&&!d.includes('\0')))deny('INVALID_EXECUTION_CONFIG');
  if(!integer(timeoutMs,100,30000)||!integer(maxBytes,1024,1048576)||!integer(maxRuns,1,256))deny('INVALID_EXECUTION_CONFIG');
  // The sandbox is optional and it is the operator's choice, not the caller's.
  // When it is present the runtime spawns through it, and its declaration
  // goes into the review manifest so the reviewed hash commits to the
  // confinement and not only to the command.
  if(sandbox!==null&&sandbox!==undefined){
   if(typeof sandbox!=='object')deny('INVALID_EXECUTION_CONFIG');
   if(typeof sandbox.launcher!=='function'||typeof sandbox.describe!=='function')deny('INVALID_EXECUTION_CONFIG');
  }
  const confinement=sandbox===null||sandbox===undefined?null:Object.freeze(JSON.parse(JSON.stringify(sandbox.describe())));
 const dir=resolve(root);
 let anchor;
 try{anchor=lstatSync(dir,{bigint:true});if(!anchor.isDirectory()||realpathSync(dir)!==dir)deny('EXECUTION_ROOT_DENIED');}catch(e){if(e.message==='EXECUTION_ROOT_DENIED')throw e;deny('EXECUTION_ROOT_DENIED');}
 const registry=new Map(),runs=new Map();
 let closed=false,last=-1;
 function now(){const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('INVALID_CLOCK');last=t;return t;}
 function principal(token){if(closed)deny('EXECUTION_RUNTIME_CLOSED');return authority.verify(token);}
 // The root is anchored by device and inode. A root that was swapped while the
 // runtime was open is refused rather than silently written to.
 function checkRoot(){
  let current;
  try{current=lstatSync(dir,{bigint:true});}catch{deny('EXECUTION_ROOT_DENIED');}
  if(!current.isDirectory()||current.dev!==anchor.dev||current.ino!==anchor.ino)deny('EXECUTION_ROOT_CHANGED');
 }
 // The program is resolved once, at registration, to an absolute path of an
 // existing executable file. A name that is not found is refused at startup
 // rather than at execution time, so a missing program never becomes a
 // runtime surprise.
 function resolveProgram(program){
  if(typeof program!=='string'||!program||program.length>512||program.includes('\0'))deny('INVALID_COMMAND_SPEC');
  const candidates=isAbsolute(program)?[program]:(program.includes(sep)?[]:binDirs.map(d=>join(d,program)));
  for(const candidate of candidates){
   try{
    const info=statSync(candidate);
    if(!info.isFile())continue;
    accessSync(candidate,constants.X_OK);
    return candidate;
   }catch{/* the next candidate is tried */}
  }
  deny('EXECUTION_PROGRAM_DENIED');
 }
 for(const command of commands){
  if(!exact(command,COMMAND_FIELDS))deny('INVALID_COMMAND_SPEC');
  if(!label(command.id)||registry.has(command.id))deny('INVALID_COMMAND_SPEC');
  if(!Array.isArray(command.args)||command.args.length>32||!command.args.every(a=>typeof a==='string'&&a.length<=1024))deny('INVALID_COMMAND_SPEC');
  if(!Array.isArray(command.inputs)||command.inputs.length>8)deny('INVALID_COMMAND_SPEC');
  const names=new Set();
  for(const input of command.inputs){
   if(!exact(input,INPUT_FIELDS)||!label(input.name)||names.has(input.name))deny('INVALID_COMMAND_SPEC');
   if(!integer(input.at,0,31)||input.at>=command.args.length)deny('INVALID_COMMAND_SPEC');
   if(input.pattern!==null&&(typeof input.pattern!=='string'||input.pattern.length>256))deny('INVALID_COMMAND_SPEC');
   if(typeof input.path!=='boolean')deny('INVALID_COMMAND_SPEC');
   names.add(input.name);
  }
  if(typeof command.cwd!=='string'||!command.cwd||command.cwd.length>512||command.cwd.includes('\0'))deny('INVALID_COMMAND_SPEC');
  if(!integer(command.cost_micro,0,Number.MAX_SAFE_INTEGER)||!integer(command.micro_per_kib,0,Number.MAX_SAFE_INTEGER))deny('INVALID_COMMAND_SPEC');
  if(!integer(command.max_output_bytes,1024,maxBytes)||!integer(command.timeout_ms,100,timeoutMs))deny('INVALID_COMMAND_SPEC');
  const positions=new Set();
  for(const input of command.inputs){
   if(positions.has(input.at))deny('INVALID_COMMAND_SPEC');
   positions.add(input.at);
  }
  registry.set(command.id,Object.freeze({...command,program:resolveProgram(command.program),inputs:Object.freeze(command.inputs.map(i=>Object.freeze({...i})))}));
 }
 // The working directory is always inside the root. A command can be pointed
 // at a subdirectory of the sandbox but never out of it.
 function resolveCwd(command){
  if(isAbsolute(command.cwd))deny('EXECUTION_PATH_DENIED');
  const target=resolve(dir,command.cwd);
  if(target!==dir&&!target.startsWith(dir+sep))deny('EXECUTION_PATH_DENIED');
  return target;
 }
 // Caller values are data, never syntax. They are bounded, control free,
 // pattern checked when the operator declared a pattern and confined to the
 // sandbox when the operator marked the input as a path. A value replaces one
 // argument position and nothing else.
 function resolveInputs(command,values){
  if(values===undefined||values===null)values={};
  if(typeof values!=='object'||Array.isArray(values))deny('EXECUTION_INPUT_DENIED');
  const declared=new Map(command.inputs.map(i=>[i.name,i]));
  for(const key of Object.keys(values))if(!declared.has(key))deny('EXECUTION_INPUT_DENIED');
  const args=[...command.args];
  const resolved=new Map();
  for(const [name,spec] of declared){
   const raw=values[name];
   if(raw===undefined||raw===null){
    deny('EXECUTION_INPUT_DENIED');
   }
   if(typeof raw!=='string'||raw.length>256)deny('EXECUTION_INPUT_DENIED');
   if(CONTROL.test(raw))deny('EXECUTION_INPUT_DENIED');
   if(spec.pattern!==null){
    let pattern;
    try{pattern=new RegExp(spec.pattern,'u');}catch{deny('EXECUTION_INPUT_DENIED');}
    if(!pattern.test(raw))deny('EXECUTION_INPUT_DENIED');
   }
   if(spec.path){
    if(isAbsolute(raw))deny('EXECUTION_PATH_DENIED');
    const target=resolve(dir,raw);
    if(target!==dir&&!target.startsWith(dir+sep))deny('EXECUTION_PATH_DENIED');
   }
   args[spec.at]=raw;
   resolved.set(name,raw);
  }
  return Object.freeze({args,values:Object.freeze(Object.fromEntries([...resolved.entries()].sort((a,b)=>a[0]<b[0]?-1:1)))});
 }
 // The cost of a command is declared by the operator. The reservation is the
 // worst case the command can reach, so the money is always committed before
 // the process starts and the settled amount can never exceed it.
 const costBound=command=>command.cost_micro+command.micro_per_kib*Math.ceil(command.max_output_bytes/1024);
 const costActual=(command,bytes)=>command.cost_micro+command.micro_per_kib*Math.ceil(bytes/1024);
 // The child environment is constructed, not inherited. The operator's
 // environment, and any secret in it, never reaches the process.
 function childEnv(){
  return {HOME:dir,TMPDIR:dir,PATH:binDirs.join(':'),LANG:'C',LC_ALL:'C',NODE_OPTIONS:''};
 }
 function lookup(p,id){
  if(typeof id!=='string'||id.length>64)deny('EXECUTION_RUN_DENIED');
  const run=runs.get(id);
  if(!run||!same(run.scope,{actor:p.subject,tenant:p.tenant}))deny('EXECUTION_RUN_DENIED');
  return run;
 }
 // Spawn the reviewed command. The process is terminated as a group, so a
 // child that forks does not survive the runtime that started it.
 function spawnCommand(manifest,signal){
  return new Promise(resolvePromise=>{
   let child=null,timer=null,settled=false,started=false,reason=null,truncated=false;
   let stdout=[],stderr=[],bytes=0;
   const startedAt=Date.now();
   const finish=value=>{
    if(settled)return;
    settled=true;
    if(timer)clearTimeout(timer);
    signal.removeEventListener('abort',onAbort);
    resolvePromise(value);
   };
   const kill=()=>{
    if(!child||child.killed)return;
    try{
     if(process.platform!=='win32'&&child.pid)process.kill(-child.pid,'SIGKILL');
     else child.kill('SIGKILL');
    }catch{try{child.kill('SIGKILL');}catch{/* the process is already gone */}}
   };
   const onAbort=()=>{reason??='EXECUTION_CANCELLED';kill();};
    try{
     checkRoot();
     // The process is spawned through the operator's confinement when there
     // is one. The confinement is not a caller's choice: it is the sandbox
     // the operator installed, and its declaration is already committed to
     // in the reviewed hash.
     const launch=sandbox===null||sandbox===undefined?{program:manifest.program,args:manifest.args}:sandbox.launcher(manifest.program,manifest.args);
     child=spawn(launch.program,launch.args,{cwd:manifest.cwd,env:childEnv(),shell:false,stdio:['ignore','pipe','pipe'],detached:process.platform!=='win32',windowsHide:true});
     started=true;
    }catch{finish({started:false,exitCode:null,signal:null,durationMs:0,stdout:'',stderr:'',stdoutBytes:0,stderrBytes:0,truncated:false,error:'EXECUTION_START_FAILED'});return;}
   const collect=(chunk,isOut)=>{
    bytes+=chunk.length;
    if(bytes>manifest.maxOutputBytes){
     truncated=true;
     reason??='EXECUTION_OUTPUT_LIMIT';
     kill();
     return;
    }
    if(isOut)stdout.push(chunk);else stderr.push(chunk);
   };
   child.stdout.on('data',chunk=>collect(chunk,true));
   child.stderr.on('data',chunk=>collect(chunk,false));
   child.on('error',()=>{reason??='EXECUTION_START_FAILED';});
   child.once('close',(code,term)=>{
    const out=Buffer.concat(stdout).toString('utf8'),err=Buffer.concat(stderr).toString('utf8');
    finish({started,exitCode:code,signal:term,durationMs:Date.now()-startedAt,stdout:out,stderr:err,stdoutBytes:Buffer.byteLength(out,'utf8'),stderrBytes:Buffer.byteLength(err,'utf8'),truncated,error:reason});
   });
   timer=setTimeout(()=>{reason??='EXECUTION_TIMEOUT';kill();},manifest.timeoutMs);
   signal.addEventListener('abort',onAbort,{once:true});
   if(signal.aborted)onAbort();
  });
 }
 // Prepare a command for review. Nothing runs until an operator confirms the
 // exact hash of what was reviewed.
 function prepare({token,contract,commandId,inputs}={}){
  const p=principal(token);
  validateMissionContract(contract);
  if(contract.owner_id!==p.subject)deny('OWNER_MISMATCH');
  if(contract.autonomy_level<2)deny('AUTONOMY_DENIED');
  if(contract.autonomy_level>p.level)deny('AUTONOMY_DENIED');
  if(contract.execution_mode==='delegated')deny('EXECUTION_MODE_DENIED');
  if(!p.capabilities.includes('tool.shell'))deny('CAPABILITY_DENIED');
  // The sandbox is checked before a command is even offered for review, so a
  // root that was replaced while the runtime was open is never offered.
  checkRoot();
  const command=registry.get(commandId);
  if(!command)deny('EXECUTION_COMMAND_DENIED');
  const tool='shell.'+command.id;
  if(!contract.authorized_tools.includes(tool))deny('TOOL_NOT_AUTHORIZED');
  const resolved=resolveInputs(command,inputs);
  const cwd=resolveCwd(command);
  const bound=costBound(command);
  const ceiling=Math.round(contract.constraints.maximum_cost_usd*MICRO);
  if(bound>ceiling)deny('COST_LIMIT_EXCEEDED');
  if(runs.size>=maxRuns)deny('EXECUTION_CAPACITY');
  const scope={actor:p.subject,tenant:p.tenant};
   const manifest={schema:'eternyx-execution-review-v1',scope,missionId:contract.mission_id,tool,commandId:command.id,program:command.program,args:resolved.args,cwd,inputs:resolved.values,timeoutMs:command.timeout_ms,maxOutputBytes:command.max_output_bytes,costBoundMicro:bound,ceilingMicro:ceiling,principalId:p.tokenId,confinement};
  const reviewHash=digest(JSON.stringify(manifest));
  const t=now();
  const run={id:randomUUID(),scope,manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+300000,controller:null,result:null,error:null};
  runs.set(run.id,run);
  if(audit)audit.append(scope,'execution.requested',{missionId:contract.mission_id,commandId:command.id,costBoundUsd:bound/MICRO});
  return Object.freeze({id:run.id,reviewHash,commandId:command.id,tool,costBoundUsd:bound/MICRO,state:run.state});
 }
 // Run a reviewed command. The reservation is taken before the process is
 // spawned and the actual cost is charged against it afterwards.
 async function execute({token,id,reviewHash,confirmation}={}){
  const p=principal(token);
  const run=lookup(p,id);
  if(run.state!=='awaiting_review')deny('EXECUTION_RUN_INACTIVE');
  if(now()>=run.expiresAt){run.state='expired';deny('EXECUTION_RUN_EXPIRED');}
  if(reviewHash!==run.reviewHash||confirmation!=='APPROVE '+run.reviewHash)deny('EXECUTION_APPROVAL_REQUIRED');
  if(!p.capabilities.includes('tool.shell'))deny('CAPABILITY_DENIED');
  const command=registry.get(run.manifest.commandId);
  if(!command)deny('EXECUTION_COMMAND_DENIED');
  if(run.manifest.costBoundMicro>0){
   if(ledger){
    try{
     ledger.openMission(run.scope,run.manifest.missionId,run.manifest.ceilingMicro);
     ledger.reserve(run.scope,run.manifest.missionId,run.manifest.costBoundMicro);
    }catch(e){deny(e.message==='COST_LIMIT_EXCEEDED'?'COST_LIMIT_EXCEEDED':(e.message==='MISSION_NOT_OPEN'?'MISSION_NOT_OPEN':'LEDGER_DENIED'));}
   }
  }
  run.state='running';
  const controller=new AbortController();
  run.controller=controller;
  let outcome;
  try{outcome=await spawnCommand(run.manifest,controller.signal);}catch{outcome={started:false,exitCode:null,signal:null,durationMs:0,stdout:'',stderr:'',stdoutBytes:0,stderrBytes:0,truncated:false,error:'EXECUTION_START_FAILED'};}
  run.controller=null;
  const charged=outcome.started?costActual(command,outcome.stdoutBytes+outcome.stderrBytes):0;
  if(ledger&&run.manifest.costBoundMicro>0){
   try{ledger.charge(run.scope,run.manifest.missionId,charged);}catch(e){deny(e.message==='SETTLEMENT_EXCEEDS_RESERVATION'?'SETTLEMENT_EXCEEDS_RESERVATION':'LEDGER_DENIED');}
  }
  const body={schema:'eternyx-execution-receipt-v1',reviewHash:run.reviewHash,commandId:run.manifest.commandId,tool:run.manifest.tool,exitCode:outcome.exitCode??null,signal:outcome.signal??null,durationMs:outcome.durationMs??0,stdoutBytes:outcome.stdoutBytes??0,stderrBytes:outcome.stderrBytes??0,truncated:outcome.truncated===true,stdout:outcome.stdout??'',stderr:outcome.stderr??'',stdoutHash:digest(outcome.stdout??''),stderrHash:digest(outcome.stderr??''),costUsd:charged/MICRO,externalActions:true,timedOut:outcome.error==='EXECUTION_TIMEOUT',cancelled:outcome.error==='EXECUTION_CANCELLED',failed:Boolean(outcome.error),error:outcome.error??null};
  const receipt={...body,resultHash:digest(JSON.stringify(body))};
  run.result=receipt;
  run.state=outcome.error==='EXECUTION_CANCELLED'?'cancelled':(outcome.error?'failed':'completed');
  run.error=outcome.error??null;
  if(audit)audit.append(run.scope,`execution.${run.state}`,{missionId:run.manifest.missionId,commandId:run.manifest.commandId,exitCode:body.exitCode,costUsd:body.costUsd});
  return Object.freeze({id:run.id,state:run.state,reviewHash:run.reviewHash,receipt});
 }
 // Cancel a reviewed or running command. A running process is terminated
 // rather than merely marked cancelled.
 function cancel({token,id}={}){
  const p=principal(token);
  const run=lookup(p,id);
  if(run.state==='awaiting_review')run.state='cancelled';
  else if(run.state==='running'){run.state='cancelling';run.controller?.abort();}
  else if(run.state!=='cancelling')deny('EXECUTION_RUN_INACTIVE');
  if(audit)audit.append(run.scope,'execution.cancelled',{missionId:run.manifest.missionId,commandId:run.manifest.commandId});
  return Object.freeze({id:run.id,state:run.state});
 }
 function inspect({token,id}={}){
  const p=principal(token);
  const run=lookup(p,id);
  return Object.freeze({id:run.id,state:run.state,reviewHash:run.reviewHash,manifest:structuredClone(run.manifest),result:run.result?structuredClone(run.result):null,error:run.error});
 }
 // Independent receipt verification. A caller can check a receipt without
 // trusting the runtime that produced it.
 function verify({token,id,receipt}={}){
  const p=principal(token);
  const run=lookup(p,id);
  if(!receipt||typeof receipt!=='object')return false;
  const {resultHash,...body}=receipt;
  if(typeof resultHash!=='string'||!run.result)return false;
  return resultHash===digest(JSON.stringify(body))&&run.result.resultHash===resultHash&&body.stdoutHash===digest(body.stdout??'')&&body.stderrHash===digest(body.stderr??'')&&body.reviewHash===run.reviewHash;
 }
 // Close the budget of a mission and release what was not spent.
 function finish({token,contract}={}){
  const p=principal(token);
  validateMissionContract(contract);
  if(contract.owner_id!==p.subject)deny('OWNER_MISMATCH');
  if(ledger){
   // A mission that never spent anything is simply closed. Only a mission
   // the ledger does not know about is refused.
   if(ledger.state({actor:p.subject,tenant:p.tenant},contract.mission_id)){
    try{ledger.closeMission({actor:p.subject,tenant:p.tenant},contract.mission_id,0);}
    catch(e){deny(e.message==='MISSION_NOT_OPEN'?'MISSION_NOT_OPEN':'LEDGER_DENIED');}
   }
  }
  if(audit)audit.append({actor:p.subject,tenant:p.tenant},'execution.finished',{missionId:contract.mission_id});
  return Object.freeze({missionId:contract.mission_id,state:'closed'});
 }
 function catalog(){return [...registry.values()].map(c=>({id:c.id,tool:'shell.'+c.id,costMicro:c.cost_micro,microPerKib:c.micro_per_kib,maxOutputBytes:c.max_output_bytes,timeoutMs:c.timeout_ms}));}
 function status({token}={}){
  principal(token);
  return Object.freeze({retained:runs.size,maxRuns,closed});
 }
 function close(){closed=true;for(const run of runs.values())run.controller?.abort();runs.clear();}
 return Object.freeze({catalog,prepare,execute,cancel,inspect,verify,finish,status,close});
}
export {MICRO};
