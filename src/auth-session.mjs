import {randomBytes,createHash} from 'node:crypto';
import {createIdentityGateway} from './identity-gateway.mjs';
const issuer='https://devnstkszrtftfvcunwo.supabase.co/auth/v1';
const denied=()=>{throw Error('AUTH_FLOW_DENIED');};
const validString=(s,max)=>typeof s==='string'&&s.length>0&&s.length<=max&&s.isWellFormed()&&!s.includes('\0');
const credentials=(email,password)=>validString(email,254)&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)&&validString(password,1024);
const opaque=s=>validString(s,4096)&&/^[A-Za-z0-9._~-]+$/.test(s);
async function readJson(response){
 if(response.status!==200||response.redirected||response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json'||!response.body){await response.body?.cancel();denied();}
 const reader=response.body.getReader();let size=0;const chunks=[];
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536){await reader.cancel();denied();}chunks.push(Buffer.from(value));}}
 finally{reader.releaseLock();}
 const v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
 if(!v||typeof v!=='object'||Array.isArray(v))denied();return v;
}
// One controller per trusted caller. Never share an instance among accounts.
export function createAuthSession({enabled=false,publishableKey,registrationEnabled=false,confirmationUrl,fetchImpl=globalThis.fetch,clock=Date.now,timeoutMs=5000}={}){
 const gateway=createIdentityGateway({enabled,publishableKey,fetchImpl,clock,timeoutMs});
 let callback;
 if(registrationEnabled===true){
  try{callback=new URL(confirmationUrl);}catch{throw Error('INVALID_CONFIRMATION_URL');}
  if(callback.protocol!=='https:'||callback.username||callback.password||callback.search||callback.hash||callback.pathname!=='/auth/callback')throw Error('INVALID_CONFIRMATION_URL');
 }
 let session=null,pending=null,busy=false;
 async function exclusive(fn){
  if(busy)denied();busy=true;
  try{return await fn();}catch{denied();}finally{busy=false;}
 }
 async function request(path,body,bearer){
  const signal=AbortSignal.timeout(timeoutMs);
  const headers={apikey:publishableKey,accept:'application/json','content-type':'application/json'};
  if(bearer)headers.authorization=bearer;
  const response=await fetchImpl(issuer+path,{method:'POST',headers,body:JSON.stringify(body),cache:'no-store',redirect:'error',signal});
  if(path==='/logout?scope=local'){
   await response.body?.cancel();
   if(signal.aborted||response.redirected||response.status!==204)denied();
   return null;
  }
  const result=await readJson(response);if(signal.aborted)denied();return result;
 }
 async function adopt(result,prior=null){
  if(result.token_type!=='bearer'||!validString(result.access_token,8185)||!opaque(result.refresh_token))denied();
  const bearer='Bearer '+result.access_token;
  const identity=await gateway.authenticate(bearer);
  if(prior&&(identity.ownerId!==prior.ownerId||identity.sessionId!==prior.sessionId))denied();
  session={bearer,refresh:result.refresh_token,identity};
  return identity;
 }
 function signIn(email,password){return exclusive(async()=>{
  if(session||pending||!credentials(email,password))denied();
  return adopt(await request('/token?grant_type=password',{email,password}));
 });}
 function register(email,password){return exclusive(async()=>{
  if(!callback||session||pending||!credentials(email,password)||password.length<12)denied();
  const verifier=randomBytes(32).toString('base64url');
  const challenge=createHash('sha256').update(verifier).digest('base64url');
  const result=await request('/signup?redirect_to='+encodeURIComponent(callback.href),{email,password,code_challenge:challenge,code_challenge_method:'s256'});
  // Never accept an auto-confirmed session; hosted confirmation must be on.
  if(result.access_token||result.refresh_token||result.session)denied();
  pending={verifier,expiresAt:clock()+600000};
  return Object.freeze({state:'confirmation_required'});
 });}
 function confirmRegistration(code){return exclusive(async()=>{
  const current=pending;pending=null;
  if(session||!current||!opaque(code)||clock()>=current.expiresAt)denied();
  return adopt(await request('/token?grant_type=pkce',{auth_code:code,code_verifier:current.verifier}));
 });}
 function refresh(){return exclusive(async()=>{
  const prior=session;session=null;
  if(!prior)denied();
  // A failed or ambiguous rotation discards local credentials; never retry old token.
  return adopt(await request('/token?grant_type=refresh_token',{refresh_token:prior.refresh}),prior.identity);
 });}
 function identity(){return exclusive(async()=>{
  const prior=session;if(!prior)denied();
  try{const next=await gateway.authenticate(prior.bearer);
   if(next.ownerId!==prior.identity.ownerId||next.sessionId!==prior.identity.sessionId)denied();
   return next;
  }catch{session=null;denied();}
 });}
 function signOut(){return exclusive(async()=>{
  const prior=session;session=null;pending=null;
  if(!prior)return Object.freeze({state:'signed_out',remote:'not_requested'});
  try{await request('/logout?scope=local',{},prior.bearer);return Object.freeze({state:'signed_out',remote:'accepted'});}
  catch{return Object.freeze({state:'signed_out',remote:'unconfirmed'});}
 });}
 return Object.freeze({signIn,register,confirmRegistration,refresh,identity,signOut,authorizeExecution:gateway.authorizeExecution});
}
