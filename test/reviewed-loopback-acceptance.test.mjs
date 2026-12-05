import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createOllamaAdapter} from '../src/ollama.mjs';
import {runReviewedTerminal} from '../src/reviewed-session-terminal.mjs';
import {runEvidenceCli} from '../src/reviewed-evidence-operator.mjs';
const model='fixture:local',context={actor:'actor',tenant:'tenant',resource:'local-compute'};
const plan={status:'planned',tasks:[{id:'sum',tool:'math.sum',input:{values:[2,3]}}]};
async function fixture(fn,{response={},status=200,raw}={}){
 const requests=[];
 const server=createServer(async(req,res)=>{try{const chunks=[];for await(const c of req)chunks.push(c);requests.push({url:req.url,method:req.method,body:JSON.parse(Buffer.concat(chunks))});res.writeHead(status,{'Content-Type':'application/json'});res.end(raw??JSON.stringify({done:true,model,message:{role:'assistant',content:JSON.stringify(plan)},...response}))}catch{res.destroy()}});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const dir=mkdtempSync(join(tmpdir(),'eternyx-loopback-'));
 try{
 const adapter=createOllamaAdapter({enabled:true,model,port:server.address().port,timeoutMs:3000});
 const destination=join(dir,'record.json');
 const run=async(overrides={})=>{const output=[],prompts=[];const code=await runReviewedTerminal({adapter,context,request:{objective:'sum 2 and 3',evidenceIds:[]},destination,interactive:true,ask:async p=>{prompts.push(p);return p},write:v=>output.push(v),...overrides});return {code,output,prompts}};
 await fn({run,requests,destination});
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true})}
}
test('loopback transport through export and offline verification',()=>fixture(async({run,destination})=>{const r=await run();assert.equal(r.code,0);const review=JSON.parse(r.output[0]);assert.equal(runEvidenceCli([destination,review.review.reviewHash,'actor','tenant'],{write:()=>{},error:()=>{}}),0)}));
test('bounded model request and no streaming',()=>fixture(async({run,requests})=>{assert.equal((await run()).code,0);assert.equal(requests.length,1);const r=requests[0];assert.equal(r.url,'/api/chat');assert.equal(r.method,'POST');assert.equal(r.body.stream,false);assert.equal(r.body.options.num_predict,1024);assert.equal(r.body.keep_alive,0)}));
test('declined execution leaves no export',()=>fixture(async({run,destination})=>{assert.equal((await run({ask:async()=>''})).code,3);assert.equal(existsSync(destination),false)}));
test('declined publication leaves no export',()=>fixture(async({run,destination})=>{assert.equal((await run({ask:async p=>p.startsWith('APPROVE ')?p:''})).code,3);assert.equal(existsSync(destination),false)}));
for(const [name,options] of [['HTTP failure',{status:503}],['wrong model',{response:{model:'other:local'}}],['truncated generation',{response:{done_reason:'length'}}],['tool call injection',{response:{message:{role:'assistant',content:JSON.stringify(plan),tool_calls:[{}]}}}],['malformed JSON',{raw:'{'}],['oversized response',{raw:'x'.repeat(524289)}]]){
 test(name+' fails closed',()=>fixture(async({run,destination})=>{const r=await run();assert.equal(r.code,1);assert.equal(r.prompts.length,0);assert.equal(existsSync(destination),false)},options));
}
