import {randomBytes} from 'node:crypto';
import {createAuthSession} from './auth-session.mjs';
const exact=(v,keys)=>v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const deny=()=>({status:403,body:{error:'ACCOUNT_REQUEST_DENIED'}});
export function createAccountPreview({authOptions,clock=Date.now}={}){
 // Trusted operator config only. No registration/callback or workspace access.
 if(!authOptions||authOptions.enabled!==true)throw Error('ACCOUNT_PREVIEW_DISABLED');
 const sessions=new Map();let active=0;
 const ttl=15*60*1000;
 const validId=id=>typeof id==='string'&&/^[0-9a-f]{64}$/.test(id);
 function sweep(now){for(const [id,s] of sessions)if(!s.busy&&(now<s.created||now-s.created>=ttl))sessions.delete(id);}
 function open(){
  const now=clock();sweep(now);
  if(sessions.size>=8)return {status:429,body:{error:'ACCOUNT_CAPACITY'}};
  const id=randomBytes(32).toString('hex');
  sessions.set(id,{controller:createAuthSession({...authOptions,registrationEnabled:false}),created:now,busy:false,signedIn:false,attempts:0});
  return {status:200,body:{previewId:id,state:'signed_out'}};
 }
 async function handle(route,body){
  if(route==='/api/account/open')return exact(body,[])?open():deny();
  const keys=route==='/api/account/sign-in'?['previewId','email','password']:['previewId'];
  if(!exact(body,keys)||!validId(body.previewId))return deny();
  const now=clock();sweep(now);
  const s=sessions.get(body.previewId);
  if(!s||s.busy||active>=4)return deny();
  if(now<s.created||now-s.created>=ttl)return deny();
  if(route==='/api/account/sign-in'&&(s.signedIn||s.attempts>=3))return deny();
  s.busy=true;active++;
  try{
   if(route==='/api/account/sign-in'){
    s.attempts++;
    const identity=await s.controller.signIn(body.email,body.password);
    s.signedIn=true;
    return {status:200,body:{state:'signed_in',expiresAt:identity.expiresAt}};
   }
   if(route==='/api/account/sign-out'){
    sessions.delete(body.previewId);
    const result=await s.controller.signOut();
    return {status:200,body:result};
   }
   if(!s.signedIn)return deny();
   if(route==='/api/account/status'||route==='/api/account/refresh'){
    const identity=await (route.endsWith('/refresh')?s.controller.refresh():s.controller.identity());
    return {status:200,body:{state:'signed_in',expiresAt:identity.expiresAt}};
   }
   return deny();
  }catch{
   // Failed sign-in can retry up to the cap. Failed verification/rotation
   // discards the entire preview; no stale identity can survive.
   if(route!=='/api/account/sign-in')sessions.delete(body.previewId);
   return deny();
  }finally{s.busy=false;active--;}
 }
 return Object.freeze({handle,close:()=>sessions.clear()});
}
