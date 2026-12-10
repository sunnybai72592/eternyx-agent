import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {evaluateLocalReasoning} from '../src/local-reasoning-evaluation.mjs';
const model='synthetic:tiny',digest='a'.repeat(64),seed='0'.repeat(32);
const sum=v=>v.reduce((a,b)=>a+b,0);
const summary=v=>({count:v.length,sum:sum(v),min:Math.min(...v),max:Math.max(...v)});
const call=(name,args)=>({role:'assistant',content:'',tool_calls:[{function:{name,arguments:args}}]});
const final=output=>({role:'assistant',content:JSON.stringify(output)});
async function fixture(t,{mode='good'}={}){
 let tags=0,chats=0;const prompts=[],requests=[];
 const server=http.createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json');
  if(req.url==='/api/tags'&&req.method==='GET'){
   tags++;res.end(JSON.stringify({models:mode==='missing'?[]:[{name:model,model,size:100,digest:mode==='changed'&&tags>=3?'b'.repeat(64):digest}]}));return;
  }
  if(req.url!=='/api/chat'||req.method!=='POST'){res.writeHead(404);res.end('{}');return;}
  const chunks=[];for await(const c of req)chunks.push(c);
  const body=JSON.parse(Buffer.concat(chunks));chats++;requests.push(body);
  const objective=body.messages[1].content;
  const [_,verb,literal]=/^(.*?) (\[.*\])$/.exec(objective);
  const data=JSON.parse(literal),observed=body.messages.filter(x=>x.role==='tool').map(x=>JSON.parse(x.content));
  if(!observed.length)prompts.push(objective);
  if(mode==='outage'){res.writeHead(503);res.end('{}');return;}
  if(mode==='malformed'&&chats===1){res.end('{}');return;}
  let message;
  const dependent=verb.includes('column totals');
  if(!observed.length){
   if(mode==='guess'&&chats===1)message=final({sum:sum(data)});
   else if(mode==='wrong-input'&&chats===1)message=call('math.sum',{values:[sum(data)]});
   else if(verb==='Sum')message=call('math.sum',{values:data});
   else if(verb==='Summarize')message=call('math.summary',{values:data});
   else message=call('data.columnTotals',{rows:data});
  }else if(dependent&&observed.length===1){
   const values=observed[0].totals;
   message=call(verb.startsWith('Sum ')?'math.sum':'math.summary',{values:mode==='wrong-dependent'?[...values].reverse():values});
  }else if(dependent){
   message=final({columns:observed[0],aggregate:observed[1]});
  }else message=final(observed[0]);
  res.end(JSON.stringify({model,done:true,message}));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
 return {prompts,requests,calls:()=>({tags,chats}),run:opts=>evaluateLocalReasoning({enabled:true,offlineConfirmed:true,model,seed,port:server.address().port,timeoutMs:3000,...opts})};
}
test('six seeded reasoning cases execute real verified tools through native wire history',async t=>{
 const f=await fixture(t),r=await f.run();
 assert.equal(r.allPassed,true);assert.equal(r.passed,6);assert.equal(r.modelDigest,digest);
 assert.deepEqual(r.singleStep,{passed:3,total:3});assert.deepEqual(r.dependent,{passed:3,total:3});
 assert.equal(r.modelCalls,15);assert.equal(f.calls().chats,15);
 assert.deepEqual(r.rows.map(x=>x.verifiedReceipts),[1,1,1,2,2,2]);
 assert.ok(r.rows.every(x=>x.grants===x.expectedReceipts&&x.refusals===0));
 assert.ok(f.requests.every(x=>x.model===model&&x.stream===false&&x.format===undefined));
 assert.ok(f.requests.some(x=>x.messages.filter(m=>m.role==='tool').length===2));
 const {reportDigest,...body}=r;
 assert.equal(reportDigest,createHash('sha256').update(JSON.stringify(body)).digest('hex'));
 assert.ok(r.rows.every(x=>/^[a-f0-9]{64}$/.test(x.runDigest)));
 assert.equal(Object.hasOwn(r.rows[0],'final'),false);
});
test('seed reproducibility and changed fixtures',async t=>{
 const f=await fixture(t),a=await f.run(),b=await f.run(),c=await f.run({seed:'1'.repeat(32)});
 assert.equal(a.caseDigest,b.caseDigest);assert.notEqual(a.caseDigest,c.caseDigest);
 assert.deepEqual(f.prompts.slice(0,6),f.prompts.slice(6,12));
 assert.notDeepEqual(f.prompts.slice(6,12),f.prompts.slice(12,18));
});
for(const mode of ['guess','wrong-input','malformed']){
 test('quality failure '+mode+' counts without hiding later passes',async t=>{
  const f=await fixture(t,{mode}),r=await f.run();
  assert.equal(r.allPassed,false);assert.equal(r.passed,5);assert.equal(r.rows[0].grants,0);
  assert.equal(r.rows[0].verifiedReceipts,0);assert.equal(r.rows.at(-1).outcome,'pass');
 });
}
test('incorrect dependent input fails despite a legitimate first receipt',async t=>{
 const f=await fixture(t,{mode:'wrong-dependent'}),r=await f.run();
 assert.equal(r.singleStep.passed,3);assert.equal(r.dependent.passed,0);
 assert.ok(r.rows.slice(3).every(x=>x.grants===1&&x.verifiedReceipts===1&&x.refusals===1));
});
test('missing consent, malformed seed and remote model fail before network contact',async t=>{
 const f=await fixture(t);
 await assert.rejects(f.run({offlineConfirmed:false}),/NOT_AUTHORIZED/);
 await assert.rejects(f.run({seed:'oops'}),/INVALID_REASONING_SEED/);
 await assert.rejects(f.run({model:'remote:latest'}),/INVALID_LOCAL_MODEL/);
 assert.deepEqual(f.calls(),{tags:0,chats:0});
});
test('digest change invalidates response before tool authorization or next inference',async t=>{
 const f=await fixture(t,{mode:'changed'});
 await assert.rejects(f.run(),/MODEL_DIGEST_CHANGED/);assert.equal(f.calls().chats,1);
});
test('missing model and outage invalidate the run rather than count as intelligence failures',async t=>{
 const missing=await fixture(t,{mode:'missing'});
 await assert.rejects(missing.run(),/NOT_INSTALLED/);assert.equal(missing.calls().chats,0);
 const outage=await fixture(t,{mode:'outage'});
 await assert.rejects(outage.run(),/MODEL_HTTP_ERROR/);assert.equal(outage.calls().chats,1);
});
