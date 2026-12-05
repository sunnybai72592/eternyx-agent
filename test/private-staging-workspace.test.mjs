import assert from 'node:assert/strict';
import {Script} from 'node:vm';
import test from 'node:test';
import {createStagingWorker} from '../staging/worker.mjs';

const host='eternyx-agent-private-staging.example.workers.dev';
const origin='https://'+host, aud='0'.repeat(64);
const env={STAGING_HOST:host,ACCESS_AUD:aud,STAGING_ALLOW_EMAILS:'fixture@example.com',STAGING_PHASE:'admission',STAGE_DB:{}};
const owner={access:{aud,getIdentity:async()=>({user_uuid:'baea44de-405a-4ef8-bc5b-fc9b5752fc0d',email:'fixture@example.com'})}};
const worker=createStagingWorker();
const get=(path,ctx=owner)=>worker.fetch(new Request(origin+path),env,ctx);

test('Mission Control serves its shell and same-origin assets only to admitted visitors',async()=>{
 for(const [path,mime] of [['/','text/html'],['/stage.css','text/css'],['/stage.js','text/javascript']]){
  const denied=await get(path,{});
  assert.equal(denied.status,403);
  const allowed=await get(path);
  assert.equal(allowed.status,200);
  assert.equal(allowed.headers.get('content-type'),mime+'; charset=utf-8');
  assert.equal(allowed.headers.get('cache-control'),'no-store');
  assert.match(allowed.headers.get('content-security-policy'),/script-src 'self'; style-src 'self'; connect-src 'self'/);
 }
});

test('responsive workspace links reach actual controls, with no missing script bindings',async()=>{
 const [html,css,script]=await Promise.all(['/','/stage.css','/stage.js'].map(async path=>(await get(path)).text()));
 const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(match=>match[1]);
 assert.equal(new Set(ids).size,ids.length,'one unique element per id');
 for(const [,target] of html.matchAll(/(?:href="#|for="|aria-labelledby=")([^"]+)"/g))assert.ok(ids.includes(target),target);
 const nav=html.match(/<nav[^>]*>(.*?)<\/nav>/s)[1];
 assert.deepEqual([...nav.matchAll(/href="#([^"]+)"/g)].map(m=>m[1]),['console','missions','receipts']);
 for(const [,id] of script.matchAll(/\$\('([^']+)'\)/g))assert.ok(ids.includes(id),id);
 for(const id of ['prepare','plan-objective','command','approve','cancel'])assert.match(html,new RegExp('id="'+id+'"[^>]* disabled'));
 assert.match(html,/id="download-receipt" hidden/);
 assert.match(html,/id="status" role="status"/);
 assert.match(html,/id="failure" role="alert"/);
 assert.doesNotMatch(html,/(?:src|href)="https?:|\son\w+="|<style\b/);
 assert.match(css,/@media\(max-width:47rem\)[\s\S]*nav\{[^}]*position:fixed/);
 assert.match(css,/safe-area-inset-bottom/);
 assert.match(css,/:focus-visible/);
 assert.doesNotThrow(()=>new Script(script));
});
