import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

// Local, trusted caller rehearsal. Only generated, straight-line, import-free
// integer Wasm is admitted. Never instantiate caller-supplied Wasm.
const fail=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const i32=v=>int(v,-2147483648,2147483647);
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const clone=v=>structuredClone(v);
const maxBytes=8192,maxInstructions=64,maxInputs=8,maxStack=16,ttl=300000;
const ops=new Map([['add',0x6a],['sub',0x6b],['mul',0x6c],['and',0x71],['or',0x72],['xor',0x73],['eq',0x46],['lt',0x48],['select',0x1b]]);
const limits=()=>({maxBytes,maxInstructions,maxInputs,maxStack,reviewTtlMs:ttl,imports:0,memoryPages:0});
function validate(program){
 if(!exact(program,['inputs','instructions'])||!Array.isArray(program.inputs)||program.inputs.length>maxInputs||
 !Array.from(program.inputs).every(i32)||!Array.isArray(program.instructions)||program.instructions.length<1||program.instructions.length>maxInstructions)fail('INVALID_PROGRAM');
 let depth=0,peak=0;
 for(const s of program.instructions){
  if(exact(s,['op','value'])&&s.op==='const'&&i32(s.value))depth++;
  else if(exact(s,['op','index'])&&s.op==='input'&&int(s.index,0,program.inputs.length-1))depth++;
  else if(exact(s,['op'])&&ops.has(s.op)){
   const consume=s.op==='select'?3:2;
   if(depth<consume)fail('STACK_UNDERFLOW');
   depth-=consume-1;
  }else fail('INVALID_INSTRUCTION');
  if(depth>maxStack)fail('STACK_LIMIT');
  peak=Math.max(peak,depth);
 }
 if(depth!==1)fail('STACK_RESULT');
 if(Buffer.byteLength(JSON.stringify(program))>maxBytes)fail('PROGRAM_SIZE');
 return {instructionCount:program.instructions.length,inputCount:program.inputs.length,peakStack:peak};
}
function normalize(program){
 // Only exact plain JSON records; rejects sparse arrays and non-JSON values.
 validate(program);
 const copy=JSON.parse(JSON.stringify(program));
 if(!isDeepStrictEqual(copy,program))fail('NON_JSON_PROGRAM');
 return copy;
}
// The compiler creates a single function, no imports, tables, memory, globals,
// start function, branches, loops, call instructions, or arbitrary byte payloads.
const uleb=n=>{const b=[];do{const c=n&127;n>>>=7;b.push(c|(n?128:0));}while(n);return b;};
function sleb(n){
 const b=[];let more=true;
 while(more){const c=n&127;n>>=7;more=!((n===0&&(c&64)===0)||(n===-1&&(c&64)!==0));b.push(c|(more?128:0));}
 return b;
}
const section=(id,payload)=>[id,...uleb(payload.length),...payload];
function compile(program){
 const code=[0]; // zero local declaration groups
 for(const s of program.instructions){
  if(s.op==='const')code.push(0x41,...sleb(s.value));
  else if(s.op==='input')code.push(0x20,...uleb(s.index));
  else code.push(ops.get(s.op));
 }
 code.push(0x0b);
 return Uint8Array.from([0,97,115,109,1,0,0,0,
  ...section(1,[1,0x60,...uleb(program.inputs.length),...program.inputs.map(()=>0x7f),1,0x7f]),
  ...section(3,[1,0]),
  ...section(7,[1,3,114,117,110,0,0]),
  ...section(10,[1,...uleb(code.length),...code])]);
}
// Independent reference uses BigInt signed wrapping rather than Wasm or its compiler.
function reference(program){
 const stack=[],wrap=n=>BigInt.asIntN(32,n);
 for(const s of program.instructions){
  if(s.op==='const')stack.push(BigInt(s.value));
  else if(s.op==='input')stack.push(BigInt(program.inputs[s.index]));
  else if(s.op==='select'){
   const condition=stack.pop(),b=stack.pop(),a=stack.pop();
   stack.push(condition!==0n?a:b);
  }else{
   const b=stack.pop(),a=stack.pop();
   switch(s.op){
    case 'add':stack.push(wrap(a+b));break;
    case 'sub':stack.push(wrap(a-b));break;
    case 'mul':stack.push(wrap(a*b));break;
    case 'and':stack.push(wrap(a&b));break;
    case 'or':stack.push(wrap(a|b));break;
    case 'xor':stack.push(wrap(a^b));break;
    case 'eq':stack.push(a===b?1n:0n);break;
    case 'lt':stack.push(a<b?1n:0n);break;
    default:fail('INVALID_INSTRUCTION');
   }
  }
 }
 return Number(stack[0]);
}
const moduleHash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function inspectWasmProgram(program){
 const copy=normalize(program),metrics=validate(copy),bytes=compile(copy);
 if(!WebAssembly.validate(bytes))fail('INVALID_GENERATED_MODULE');
 return {schema:'eternyx-wasm-program-v1',...metrics,moduleHash:moduleHash(bytes),limits:limits(),requiresApproval:true};
}
// Trusted build tooling can export only compiler-generated modules, never supplied bytecode.
export function buildIsolatedWasmArtifact(program){
 const normalized=normalize(program),metadata=inspectWasmProgram(normalized);
 return {metadata,bytes:compile(normalized)};
}
export function evaluateIsolatedWasmReference(program){return reference(normalize(program));}
function runProgram(program,expectedHash){
 const bytes=compile(program);
 if(moduleHash(bytes)!==expectedHash)fail('MODULE_INTEGRITY');
 const module=new WebAssembly.Module(bytes);
 if(WebAssembly.Module.imports(module).length!==0||
 !isDeepStrictEqual(WebAssembly.Module.exports(module),[{name:'run',kind:'function'}]))fail('MODULE_BOUNDARY');
 const value=new WebAssembly.Instance(module,{}).exports.run(...program.inputs);
 if(!i32(value)||value!==reference(program))fail('COMPUTE_VERIFICATION');
 return value;
}
export function verifyIsolatedReceipt(manifest,receipt,approvedHash){
 try{
  if(!exact(manifest,['schema','scope','eventId','program','moduleHash','expiresAt'])||
     manifest.schema!=='eternyx-wasm-review-v1'||!scopeOK(manifest.scope)||!label(manifest.eventId)||
     !int(manifest.expiresAt,0,Number.MAX_SAFE_INTEGER)||typeof approvedHash!=='string'||hash(manifest)!==approvedHash)return false;
  const p=normalize(manifest.program);
  if(moduleHash(compile(p))!==manifest.moduleHash)return false;
  const core={schema:'eternyx-wasm-receipt-v1',reviewHash:approvedHash,moduleHash:manifest.moduleHash,value:reference(p),externalActions:false};
  return isDeepStrictEqual(receipt,{...core,resultHash:hash(core)});
 }catch{return false;}
}
export function createIsolatedCompute({mode='locked',scope,clock=Date.now,maxRuns=16}={}){
 if(mode!=='local-rehearsal')fail('ISOLATED_COMPUTE_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function'||!int(maxRuns,1,32))fail('INVALID_CONFIG');
 const owner=clone(scope),runs=new Map(),events=new Map();let last=-1;
 function now(){const v=clock();if(!int(v,0,Number.MAX_SAFE_INTEGER-ttl)||v<last)fail('INVALID_CLOCK');last=v;return v;}
 function check(ctx){if(!scopeOK(ctx)||ctx.actor!==owner.actor||ctx.tenant!==owner.tenant)fail('SCOPE_DENIED');}
 function lookup(ctx,id){check(ctx);const r=runs.get(id);if(!r)fail('RUN_DENIED');
  if(r.state==='awaiting_review'&&now()>=r.manifest.expiresAt)r.state='expired';
  return r;
 }
 function prepare(ctx,request){
  check(ctx);if(!exact(request,['eventId','program'])||!label(request.eventId))fail('INVALID_REQUEST');
  const program=normalize(request.program),metadata=inspectWasmProgram(program);
  if(events.has(request.eventId)){
   const r=lookup(ctx,events.get(request.eventId));
   if(!isDeepStrictEqual(r.manifest.program,program))fail('EVENT_CONFLICT');
   return clone(r);
  }
  if(runs.size>=maxRuns)fail('CAPACITY');
  const manifest={schema:'eternyx-wasm-review-v1',scope:clone(owner),eventId:request.eventId,program,moduleHash:metadata.moduleHash,expiresAt:now()+ttl};
  const r={id:randomUUID(),manifest,reviewHash:hash(manifest),state:'awaiting_review',result:null,error:null};
  runs.set(r.id,r);events.set(request.eventId,r.id);return clone(r);
 }
 function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))fail('INVALID_APPROVAL');
  const r=lookup(ctx,approval.id);
  if(r.state!=='awaiting_review')fail('RUN_INACTIVE');
  if(r.reviewHash!==approval.reviewHash||approval.confirmation!=='APPROVE '+r.reviewHash||hash(r.manifest)!==r.reviewHash)fail('EXACT_APPROVAL_REQUIRED');
  // Synchronous bounded work; consume grant before evaluating, never retry.
  if(now()>=r.manifest.expiresAt){r.state='expired';fail('RUN_INACTIVE');}
  r.state='running';
  try{
   const value=runProgram(r.manifest.program,r.manifest.moduleHash);
   if(now()>=r.manifest.expiresAt)fail('EXECUTION_EXPIRED');
   const core={schema:'eternyx-wasm-receipt-v1',reviewHash:r.reviewHash,moduleHash:r.manifest.moduleHash,value,externalActions:false};
   const receipt={...core,resultHash:hash(core)};
   if(!verifyIsolatedReceipt(r.manifest,receipt,r.reviewHash))fail('COMPUTE_VERIFICATION');
   r.result=receipt;r.state='completed';
  }catch(e){r.state='failed';r.error=e.message==='EXECUTION_EXPIRED'?'EXECUTION_EXPIRED':'COMPUTE_FAILED';}
  return clone(r);
 }
 function cancel(ctx,id){const r=lookup(ctx,id);if(r.state!=='awaiting_review')fail('RUN_INACTIVE');r.state='cancelled';return clone(r);}
 return Object.freeze({prepare,execute,cancel,inspect:(ctx,id)=>clone(lookup(ctx,id)),status:ctx=>{check(ctx);return {retained:runs.size,maxRuns,limits:limits()};}});
}
