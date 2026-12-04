const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const revision=v=>Number.isSafeInteger(v)&&v>=1;
const validText=(v,max)=>typeof v==='string'&&v.length>0&&v.isWellFormed()&&!v.includes('\0')&&Buffer.byteLength(v,'utf8')<=max;
export const CONTEXT_CONSENT='USE_SELECTED_LOCAL_MEMORY_ONCE';
// Server supplies an already scoped store. Never accept note content, actor,
// tenant, or provider configuration from a contextual planning request.
export function resolveSelectedMemory(memory,refs,consent){
 if(consent!==CONTEXT_CONSENT||!Array.isArray(refs)||refs.length<1||refs.length>3)deny('MEMORY_CONSENT_REQUIRED');
 if(!memory)deny('LOCAL_MEMORY_DISABLED');
 const seen=new Set(),records=[];
 for(const ref of refs){
  if(!exact(ref,['id','revision'])||!uuid(ref.id)||!revision(ref.revision)||seen.has(ref.id))deny('INVALID_CONTEXT_REFERENCE');
  seen.add(ref.id);
  const r=memory.get(ref.id);
  if(!r||r.revision!==ref.revision)deny('CONTEXT_STALE');
  records.push({id:r.id,revision:r.revision,kind:r.kind,title:r.title,body:r.body});
 }
 return encodeContext(records);
}
export function encodeContext(records){
 if(!Array.isArray(records)||records.length<1||records.length>3)deny('INVALID_CONTEXT');
 const seen=new Set();
 for(const r of records){
  if(!exact(r,['id','revision','kind','title','body'])||!uuid(r.id)||!revision(r.revision)||seen.has(r.id)||!['note','preference','knowledge','procedure','project'].includes(r.kind)||!validText(r.title,160)||!validText(r.body,4096))deny('INVALID_CONTEXT');
  seen.add(r.id);
 }
 const encoded=JSON.stringify(records);
 if(Buffer.byteLength(encoded,'utf8')>4096)deny('CONTEXT_TOO_LARGE');
 return encoded;
}
