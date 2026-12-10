import {createGuardedContext,createContextScreener} from './guarded-context.mjs';

// The boundary this module owns.
//
// A selected memory record was written in another session, so it is outside
// the trust root the moment it is selected for a model.
export const MODEL_BOUNDARY = Object.freeze({
  id: 'memory.selected-record',
  kind: 'memory record',
  screening: 'guarded-context',
  delegates: null,
  note: 'Every selected record is screened by the guard before it reaches a model.'
});

const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const revision=v=>Number.isSafeInteger(v)&&v>=1;
const validText=(v,max)=>typeof v==='string'&&v.length>0&&v.isWellFormed()&&!v.includes('\0')&&Buffer.byteLength(v,'utf8')<=max;
export const CONTEXT_CONSENT='USE_SELECTED_LOCAL_MEMORY_ONCE';
// Server supplies an already scoped store. Never accept note content, actor,
// tenant, or provider configuration from a contextual planning request.
//
// A selected memory record is outside the trust root the moment it is chosen
// for a model: it was written by an operator in another session and it is
// shown to a model that has no other reason to obey it. The guard is not
// optional here, so a caller that supplies no context gets the guard rather
// than the old behaviour. A record that fails inspection is withheld whole
// and never enters the model's context; the caller is told what was withheld
// and why, and the record's digest, but not the record.
export function selectMemoryRecords(memory,refs,consent,context=null){
 if(consent!==CONTEXT_CONSENT||!Array.isArray(refs)||refs.length<1||refs.length>3)deny('MEMORY_CONSENT_REQUIRED');
 if(!memory)deny('LOCAL_MEMORY_DISABLED');
 if(context===null)context=createContextScreener(createGuardedContext());
 if(typeof context.screen!=='function')deny('INVALID_CONTEXT');
 const seen=new Set(),records=[],withheld=[];
 for(const ref of refs){
  if(!exact(ref,['id','revision'])||!uuid(ref.id)||!revision(ref.revision)||seen.has(ref.id))deny('INVALID_CONTEXT_REFERENCE');
  seen.add(ref.id);
  const r=memory.get(ref.id);
  if(!r||r.revision!==ref.revision)deny('CONTEXT_STALE');
  const screened=context.screen({source:'memory',id:r.id,content:typeof r.body==='string'?r.body:JSON.stringify(r.body)});
  if(!screened.shown){withheld.push({id:r.id,reason:screened.reason,digest:screened.digest});continue;}
  records.push({id:r.id,revision:r.revision,kind:r.kind,title:r.title,body:r.body});
 }
 if(!records.length)deny('CONTEXT_WITHHELD');
 return {context:encodeContext(records),withheld};
}

export function resolveSelectedMemory(memory,refs,consent,context=null){
 return selectMemoryRecords(memory,refs,consent,context).context;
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
