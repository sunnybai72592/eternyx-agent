// Phase 03B: pure offline request/response rehearsal. No fetch, SDK, credentials,
// adapter injection, wall-clock I/O or entrypoint wiring. Never dispatch the descriptor.
// All provider labels, zero pricing and usage values are simulated, not attested.
export const SCHEMA = "eternyx-openrouter-mock-v1";
export const PROFILE = Object.freeze({"alias":"muse-ember","model":"meta/muse-ember-1.1:free","providerSlug":"meta","providerLabel":"Meta"});
export const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
export const TIMEOUT_MS = 25000;
const MAX_BODY_BYTES=524288, MAX_OUTPUT_BYTES=32768, MAX_TOKENS=128;
const fail = code=>{throw Error(code)};
const plain = v=>v!==null&&typeof v==="object"&&Object.getPrototypeOf(v)===Object.prototype;
const exact = (v,keys)=>plain(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const integer = (v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const bytes = v=>encodeURIComponent(v).replace(/%[0-9A-F]{2}/g,"x").length;
const bounded = (v,max)=>typeof v==="string"&&v.length<=max&&v.isWellFormed()&&!v.includes("\0")&&v.trim().length>0&&bytes(v)<=max;

export function buildMockRequest(input){
 if(!exact(input,["mode","requestId","modelAlias","fixtureId"])||input.mode!=="mock-only"||typeof input.requestId!=="string"||!/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId)||input.modelAlias!==PROFILE.alias||input.fixtureId!=="synthetic-greeting-v1")fail("OPENROUTER_MOCK_ADMISSION_DENIED");
 return {schema:SCHEMA,mode:"mock-only",requestId:input.requestId,externalDispatch:false,timeoutMs:TIMEOUT_MS,request:{url:ENDPOINT,method:"POST",redirect:"error",headers:{"Content-Type":"application/json"},body:{model:PROFILE.model,messages:[{role:"system",content:"Answer the synthetic fixture concisely."},{role:"user",content:"Return the text Hello fixture."}],stream:false,max_completion_tokens:MAX_TOKENS,provider:{only:[PROFILE.providerSlug],allow_fallbacks:false,require_parameters:true,data_collection:"deny",max_price:{prompt:0,completion:0,request:0,image:0}}}}};
}

function failure(id,code){
 return {schema:SCHEMA,mode:"mock-only",requestId:id,modelAlias:PROFILE.alias,status:"failed",text:null,usage:{inputTokens:null,outputTokens:null,totalTokens:null,costCredits:null,source:"unknown"},error:{code,outcome:"simulated-uncertain"},reconciliationRequired:true,externalDispatch:false,retryAllowed:false};
}

export function parseMockResponse(input,envelope){
 const {requestId}=buildMockRequest(input);
 const reject=code=>failure(requestId,code);
 if(!exact(envelope,["kind","elapsedMs","status","contentType","body"])||!["response","network-error"].includes(envelope.kind)||!integer(envelope.elapsedMs,0,600000))return reject("invalid-response");
 if(envelope.elapsedMs>=TIMEOUT_MS)return reject("timeout");
 if(envelope.kind==="network-error")return reject("network");
 if(!integer(envelope.status,100,599))return reject("invalid-response");
 if(envelope.status!==200){
  if(envelope.status===429)return reject("rate-limit");
  if(envelope.status===401||envelope.status===403)return reject("configuration");
  if(envelope.status>=500)return reject("unavailable");
  return reject("rejected");
 }
 if(typeof envelope.contentType!=="string"||envelope.contentType.split(";")[0].trim().toLowerCase()!=="application/json"||!bounded(envelope.body,MAX_BODY_BYTES))return reject("invalid-response");
 let data;
 try{data=JSON.parse(envelope.body)}catch{return reject("invalid-response")}
 if(!plain(data)||data.error!=null||data.model!==PROFILE.model||data.provider!==PROFILE.providerLabel||typeof data.id!=="string"||!/^gen-[A-Za-z0-9_-]{1,120}$/.test(data.id)||!Array.isArray(data.choices)||data.choices.length!==1)return reject("invalid-response");
 const choice=data.choices[0];
 if(!plain(choice)||choice.index!==0||choice.error!=null)return reject("invalid-response");
 if(choice.finish_reason==="length")return reject("truncated");
 if(choice.finish_reason!=="stop")return reject("invalid-response");
 const m=choice.message;
 if(!plain(m)||m.role!=="assistant"||m.refusal!=null||m.function_call!=null||m.tool_calls!=null&&(!Array.isArray(m.tool_calls)||m.tool_calls.length!==0)||!bounded(m.content,MAX_OUTPUT_BYTES))return reject("invalid-response");
 const u=data.usage;
 if(!plain(u)||!integer(u.prompt_tokens,0,1000000)||!integer(u.completion_tokens,1,MAX_TOKENS)||!integer(u.total_tokens,1,1000000+MAX_TOKENS)||u.total_tokens!==u.prompt_tokens+u.completion_tokens||typeof u.cost!=="number"||!Number.isFinite(u.cost)||u.cost!==0||u.is_byok!==undefined&&u.is_byok!==false)return reject("usage-unverified");
 // If optional cost details are present, accept only explicit finite zero values.
 if(u.cost_details!=null&&(!plain(u.cost_details)||Object.values(u.cost_details).some(v=>typeof v!=="number"||!Number.isFinite(v)||v!==0)))return reject("usage-unverified");
 return {schema:SCHEMA,mode:"mock-only",requestId,modelAlias:PROFILE.alias,status:"complete",text:m.content,usage:{inputTokens:u.prompt_tokens,outputTokens:u.completion_tokens,totalTokens:u.total_tokens,costCredits:0,source:"synthetic"},error:null,reconciliationRequired:false,externalDispatch:false,retryAllowed:false};
}
