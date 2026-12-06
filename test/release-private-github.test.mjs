import test from 'node:test';
import assert from 'node:assert/strict';
import {scopedReleaseGitHub} from '../src/release-private-github.mjs';
import {startLocalWeb} from '../src/local-web.mjs';
const repository='example/private', token='github_pat_'+'x'.repeat(32);
const config={repository,token}, base='a'.repeat(40), head='b'.repeat(40);
const api='https://api.github.com/repos/';

test('scoped token is only attached to the one configured repository',async()=>{
 const sent=[];
 const fetch=scopedReleaseGitHub(config,async (url,options)=>{sent.push([url,options]);return Response.json([]);});
 for(const repo of ['EXAMPLE/Private','example/private-copy','other/private'])
  await fetch(api+repo+'/deployments',{method:'GET',headers:{Authorization:'must not be forwarded'}});
 assert.equal(sent[0][1].headers.get('Authorization'),'Bearer '+token);
 assert.equal(sent[1][1].headers.has('Authorization'),false);
 assert.equal(sent[2][1].headers.has('Authorization'),false);
 assert.ok(sent.every(([,o])=>o.redirect==='error'));
});
test('rejects writes, non-GitHub destinations, arbitrary paths, and unsupported token config',()=>{
 let calls=0;
 const fetch=scopedReleaseGitHub(config,()=>{calls++;});
 for(const [url,method] of [
  [api+repository+'/deployments','POST'],
  [api+repository+'/contents','GET'],
  [api+repository+'/deployments/0/statuses','GET'],
  ['https://api.github.com.example.net/repos/'+repository+'/deployments','GET'],
  ['https://user@api.github.com/repos/'+repository+'/deployments','GET']
 ]) assert.throws(()=>fetch(url,{method}),/RELEASE_REQUEST_DENIED/);
 assert.equal(calls,0);
 assert.throws(()=>scopedReleaseGitHub({...config,token:'ghp_legacy'}),/INVALID_PRIVATE_RELEASE_CONFIG/);
 assert.throws(()=>scopedReleaseGitHub({token}),/INVALID_PRIVATE_RELEASE_CONFIG/);
});
test('local web executes real HTTP consent flow without exposing the credential',async t=>{
 let calls=0;
 const web=await startLocalWeb({port:0,releaseDetectiveEnabled:true,releasePrivateConfig:config,releaseFetch:async (url,options)=>{
  calls++;
  const parsed=new URL(url), privateCall=parsed.pathname.startsWith('/repos/example/private/');
  assert.equal(options.headers.get('Authorization'),privateCall?'Bearer '+token:null);
  if(parsed.pathname.includes('/compare/'))return Response.json({base_commit:{sha:base},status:'ahead',ahead_by:1,behind_by:0,files:[]});
  if(parsed.pathname.endsWith('/actions/runs'))return Response.json({total_count:0,workflow_runs:[]});
  return Response.json([]);
 }});
 t.after(()=>web.close());
 const session=await(await fetch(web.origin+'/api/session')).json();
 assert.equal(session.releasePrivateEnabled,true);
 assert.ok(!JSON.stringify(session).includes(token));
 for(const repo of [repository,'example/public']){
  const response=await fetch(web.origin+'/api/release-detective',{method:'POST',
   headers:{Origin:web.origin,'X-Eternyx-Token':session.token,'Content-Type':'application/json'},
   body:JSON.stringify({repo,base,head,consent:true})});
  assert.equal(response.status,200);
  const raw=await response.text();assert.ok(!raw.includes(token));assert.equal(JSON.parse(raw).partial,false);
 }
 assert.equal(calls,6);
 await assert.rejects(startLocalWeb({releasePrivateConfig:config}),/INVALID_PRIVATE_RELEASE_CONFIG/);
});
