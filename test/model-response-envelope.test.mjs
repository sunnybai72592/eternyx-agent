import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createOllamaTransport} from '../src/ollama-transport.mjs';
import {createOpenAICompatibleTransport} from '../src/openai-compatible-transport.mjs';
import {buildRequest} from '../src/model-protocol.mjs';
const model='synthetic:tiny';
const request=buildRequest({system:'Synthetic test only',messages:[{role:'user',content:'Say OK'}],tools:[],maxTokens:32});
async function fixture(t,replies){
 const server=http.createServer(async(req,res)=>{
  for await(const chunk of req){}
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify(replies.shift()));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 return server.address().port;
}
test('Ollama transport rejects invalid top-level JSON and remains usable',async t=>{
 const bad=[null,false,42,'response',[],{}, {done:true,model,message:null}];
 const port=await fixture(t,[...bad,{done:true,model,message:{role:'assistant',content:'OK'}}]);
 const adapter=createOllamaTransport({enabled:true,model,port,timeoutMs:3000});
 for(const ignored of bad)await assert.rejects(adapter.complete(request),/INVALID_MODEL_RESPONSE/);
 assert.deepEqual(await adapter.complete(request),{text:'OK',toolCalls:[]});
});
test('OpenAI-compatible transport rejects malformed choices and remains usable',async t=>{
 const bad=[null,[],{},...([null,false,42,'choice',[],{}].map(c=>({choices:[c]})))];
 const port=await fixture(t,[...bad,{choices:[{finish_reason:'stop',message:{role:'assistant',content:'OK'}}]}]);
 const adapter=createOpenAICompatibleTransport({enabled:true,model,port,timeoutMs:3000});
 for(const ignored of bad)await assert.rejects(adapter.complete(request),/INVALID_MODEL_RESPONSE/);
 assert.deepEqual(await adapter.complete(request),{text:'OK',toolCalls:[]});
});
