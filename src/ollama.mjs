import http from 'node:http';
const MAX_BYTES=524288;
const deny=code=>{throw new Error(code);};
// Only an explicitly enabled trusted, offline Ollama server on IPv4 loopback.
// The server itself must be configured to disable cloud features; this client
// cannot attest its network behavior. No redirects, proxies or model downloads.
export function createOllamaAdapter({enabled=false,model,port=11434,timeoutMs=120000}={}){
 if(enabled!==true)deny('LOCAL_MODEL_DISABLED');
 if(typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}:[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(model)||/cloud|remote/i.test(model))deny('INVALID_LOCAL_MODEL');
 if(!Number.isInteger(port)||port<1||port>65535)deny('INVALID_PORT');
 if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)deny('INVALID_TIMEOUT');
 return Object.freeze({generate({system,objective,context,conversation,projectContext,researchContext}){
  if(typeof system!=='string'||system.length>10000||typeof objective!=='string'||objective.length>2000)deny('INVALID_MODEL_REQUEST');
  if(context!==undefined&&(typeof context!=='string'||Buffer.byteLength(context,'utf8')>4096))deny('INVALID_MODEL_REQUEST');
  if(conversation!==undefined&&(context!==undefined||typeof conversation!=='string'||Buffer.byteLength(conversation,'utf8')>4096))deny('INVALID_MODEL_REQUEST');
  if(projectContext!==undefined&&(context!==undefined||conversation!==undefined||typeof projectContext!=='string'||Buffer.byteLength(projectContext,'utf8')>4096))deny('INVALID_MODEL_REQUEST');
  if(researchContext!==undefined&&(context!==undefined||conversation!==undefined||projectContext!==undefined||typeof researchContext!=='string'||Buffer.byteLength(researchContext,'utf8')>4096))deny('INVALID_MODEL_REQUEST');
  const userContent=researchContext!==undefined?JSON.stringify({query:objective,evidence:JSON.parse(researchContext)}):projectContext!==undefined?JSON.stringify({objective,selectedSource:JSON.parse(projectContext)}):conversation!==undefined?JSON.stringify({message:objective,previousConversation:JSON.parse(conversation)}):context===undefined?objective:JSON.stringify({objective,selectedMemory:JSON.parse(context)});
  const body=JSON.stringify({model,stream:false,format:'json',messages:[{role:'system',content:system},{role:'user',content:userContent}],options:{temperature:0,num_predict:1024,num_ctx:4096},keep_alive:0});
  return new Promise((resolve,reject)=>{
   let timer,req,settled=false;
   function finish(error,value){
    if(settled)return;
    settled=true;clearTimeout(timer);
    if(error){req?.destroy();reject(new Error(error));}else resolve(value);
   }
   req=http.request({hostname:'127.0.0.1',port,path:'/api/chat',method:'POST',agent:false,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{
    if(res.statusCode!==200){finish('MODEL_HTTP_ERROR');return;}
    let bytes=0;const parts=[];
    res.on('data',chunk=>{bytes+=chunk.length;if(bytes>MAX_BYTES){finish('MODEL_RESPONSE_TOO_LARGE');return;}parts.push(chunk);});
    res.on('error',()=>finish('MODEL_CONNECTION_ERROR'));
    res.on('aborted',()=>finish('MODEL_CONNECTION_ERROR'));
    res.on('end',()=>{
     if(settled)return;
     try{
      const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));
      if(parsed.done!==true||parsed.error||parsed.done_reason==='length'||parsed.model!==model||parsed.message?.role!=='assistant'||typeof parsed.message.content!=='string'||(Object.hasOwn(parsed.message,'tool_calls')&&(!Array.isArray(parsed.message.tool_calls)||parsed.message.tool_calls.length!==0)))throw Error();
      finish(null,parsed.message.content);
     }catch{finish('INVALID_MODEL_RESPONSE');}
    });
   });
   req.on('error',()=>finish('MODEL_CONNECTION_ERROR'));
   timer=setTimeout(()=>finish('MODEL_TIMEOUT'),timeoutMs);
   req.end(body);
  });
 }});
}
