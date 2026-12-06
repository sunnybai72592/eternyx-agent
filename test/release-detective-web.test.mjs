import test from 'node:test';
import assert from 'node:assert/strict';
import {startLocalWeb} from '../src/local-web.mjs';
const base='a'.repeat(40), head='b'.repeat(40);
const input={repo:'example/repo',base,head,consent:true};

async function setup(t, options){
 const app=await startLocalWeb({port:0,...options});
 t.after(()=>app.close());
 const session=await(await fetch(app.origin+'/api/session')).json();
 const post=(body=input, headers={})=>fetch(app.origin+'/api/release-detective',{method:'POST',
  headers:{Origin:app.origin,'X-Eternyx-Token':session.token,'Content-Type':'application/json',...headers},
  body:JSON.stringify(body)});
 return {app,session,post};
}
test('disabled by default, and never sends an unapproved request',async t=>{
 let calls=0;
 const {session,post}=await setup(t,{releaseFetch:()=>{calls++;throw Error('unexpected');}});
 assert.equal(session.releaseDetectiveEnabled,false);
 assert.equal((await post()).status,503);
 assert.equal(calls,0);
});
test('requires same origin, token and exact public GitHub input consent',async t=>{
 let calls=0;
 const {session,post}=await setup(t,{releaseDetectiveEnabled:true,releaseFetch:()=>{calls++;throw Error('unexpected');}});
 assert.equal(session.releaseDetectiveEnabled,true);
 assert.equal((await post(input,{Origin:'https://other.invalid'})).status,403);
 assert.equal((await post(input,{'X-Eternyx-Token':'wrong'})).status,403);
 assert.equal((await post({...input,consent:false})).status,400);
 assert.equal((await post({...input,token:'surprise'})).status,400);
 assert.equal((await post({...input,repo:'https://other.invalid'})).status,400);
 assert.equal(calls,0);
});
test('serves the panel and report, rejects parallel requests and labels partial evidence',async t=>{
 let calls=0, unblock, started;
 const reached=new Promise(res=>started=res);
 const blocked=new Promise(res=>unblock=res);
 const {app,post}=await setup(t,{releaseDetectiveEnabled:true,releaseFetch:async(url,options)=>{
  calls++;assert.equal(options.method,'GET');assert.equal(new URL(url).host,'api.github.com');
  if(url.includes('/compare/')){
   started();await blocked;
   return Response.json({base_commit:{sha:base},ahead_by:1,behind_by:0,status:'ahead',
    files:[{status:'modified',filename:'README.md',additions:1,deletions:0}]});
  }
  if(url.includes('/actions/runs'))return new Response('',{status:429});
  return Response.json([]);
 }});
 const html=await(await fetch(app.origin)).text();
 assert.match(html,/id="release-detective"[^>]+hidden/);
 const script=await(await fetch(app.origin+'/release-detective.js')).text();
 assert.match(script,/textContent=data\.summary/);
 const first=post();
 let second;
 try{await reached;second=await post();}finally{unblock();}
 assert.equal(second.status,409);
 const res=await first;
 assert.equal(res.status,200);
 const data=await res.json();
 assert.equal(data.partial,true);
 assert.match(data.summary,/README\.md/);
 assert.match(data.summary,/GitHub rate limit reached/);
 assert.match(data.summary,/No matching GitHub deployment records/);
 assert.equal(data.sources.length,1);
 assert.equal(calls,3);
});
