// Server-side identity adapter; not mounted to the local web server.
const origin='https://devnstkszrtftfvcunwo.supabase.co';
const issuer=origin+'/auth/v1';
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const deny=()=>{throw Error('AUTH_DENIED');};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function parseSegment(segment){
 const bytes=Buffer.from(segment,'base64url');
 if(bytes.toString('base64url')!==segment)deny();
 const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 if(!object(parsed))deny();
 return parsed;
}
function inspect(bearer,now){
 if(typeof bearer!=='string'||bearer.length>8192||!/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(bearer))deny();
 const [header,payload]=bearer.slice(7).split('.');
 const h=parseSegment(header),c=parseSegment(payload);
 if(!['HS256','RS256','ES256'].includes(h.alg)||h.crit!==undefined||c.iss!==issuer||c.aud!=='authenticated'||c.role!=='authenticated'||c.is_anonymous!==false||!uuid(c.sub)||!uuid(c.session_id))deny();
 if(!Number.isSafeInteger(c.exp)||!Number.isSafeInteger(c.iat)||!Number.isSafeInteger(now)||now<0||c.exp<=now||c.iat>now+30||c.exp<=c.iat||c.exp-c.iat>3600||('nbf' in c&&(!Number.isSafeInteger(c.nbf)||c.nbf>now)))deny();
 return c;
}
async function boundedJson(response){
 if(response.status!==200||response.redirected||response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json'||!response.body){
  await response.body?.cancel();deny();
 }
 const reader=response.body.getReader();const chunks=[];let size=0;
 try{
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536){await reader.cancel();deny();}chunks.push(Buffer.from(value));}
 }finally{reader.releaseLock();}
 const result=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
 if(!object(result))deny();return result;
}
// Only a new publishable API key is supported. No legacy or privileged key.
export function createIdentityGateway({enabled=false,publishableKey,fetchImpl=globalThis.fetch,clock=Date.now,timeoutMs=5000}={}){
 if(enabled!==true)throw Error('AUTH_GATEWAY_DISABLED');
 if(typeof publishableKey!=='string'||!/^sb_publishable_[A-Za-z0-9_-]{10,200}$/.test(publishableKey)||typeof fetchImpl!=='function'||typeof clock!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<50||timeoutMs>10000)throw Error('INVALID_AUTH_CONFIG');
 let active=0;
 async function authenticate(bearer){
  if(active>=8)deny();
  active++;
  try{
   // Unverified claims are used only to reject early. Never authorize until
   // the original token has been validated by the fixed project's Auth API.
   const c=inspect(bearer,Math.floor(clock()/1000));
   const signal=AbortSignal.timeout(timeoutMs);
   const response=await fetchImpl(issuer+'/user',{method:'GET',headers:{apikey:publishableKey,authorization:bearer,accept:'application/json'},redirect:'error',cache:'no-store',signal});
   const user=await boundedJson(response);
   if(signal.aborted||user.id!==c.sub||user.is_anonymous!==false||typeof user.email_confirmed_at!=='string'||!Number.isFinite(Date.parse(user.email_confirmed_at)))deny();
   inspect(bearer,Math.floor(clock()/1000));
   // Do not forward bearer, email, metadata, roles or provider response.
   return Object.freeze({ownerId:c.sub,sessionId:c.session_id,expiresAt:c.exp,scope:'profile-only'});
  }catch{deny();}finally{active--;}
 }
 // The provider check above is NOT immediate signout/revocation enforcement.
 // Sensitive operations stay locked until a trusted live session check and
 // an independently authorized execution boundary are implemented.
 function authorizeExecution(){throw Error('EXECUTION_AUTH_LOCKED');}
 return Object.freeze({authenticate,authorizeExecution});
}
