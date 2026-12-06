import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectRelease,renderRelease} from '../src/release-detective.mjs';

const base='a'.repeat(40), head='b'.repeat(40), input={repo:'example/repo',base,head};
const compare=()=>({base_commit:{sha:base},ahead_by:1,behind_by:0,status:'ahead',files:[]});
const run={id:7,event:'push',head_sha:head,status:'completed',conclusion:'success',name:'CI'};
const response=data=>Response.json(data);
const mock=(changes=compare(), runs={total_count:0,workflow_runs:[]}, deployments=[])=>async raw=>{
  const url=new URL(raw);
  if(url.pathname.includes('/compare/'))return response(changes);
  if(url.pathname.endsWith('/actions/runs'))return response(runs);
  return response(deployments);
};

test('empty commit range and absent sources are not claimed as deployments',async()=>{
  const r=await inspectRelease(input,mock());
  assert.equal(r.changes.ahead,1);
  assert.equal(r.changes.files.length,0);
  assert.match(renderRelease(r),/No matching GitHub deployment records found/);
  assert.match(renderRelease(r),/not proof of what is live/);
});
test('compares files, splits workflow and deployment evidence, and uses only bounded GitHub reads',async()=>{
  const requests=[];
  const r=await inspectRelease(input,async (raw,options)=>{
    const url=new URL(raw);
    assert.equal(url.origin,'https://api.github.com');
    assert.equal(options.method,'GET');
    assert.equal(options.redirect,'error');
    assert.ok(options.signal);
    assert.equal(options.headers.Authorization,undefined);
    requests.push(url.pathname);
    if(url.pathname.includes('/compare/'))return response({...compare(),files:[{filename:'new.md',previous_filename:'old.md',status:'renamed',additions:2,deletions:1}]});
    if(url.pathname.endsWith('/actions/runs')){
      assert.equal(url.searchParams.get('head_sha'),head);
      assert.equal(url.searchParams.get('event'),'push');
      return response({total_count:1,workflow_runs:[run]});
    }
    if(url.pathname.endsWith('/deployments')){
      assert.equal(url.searchParams.get('sha'),head);
      return response([{id:8,sha:head,environment:'staging',statuses_url:'https://example.org'}]);
    }
    assert.match(url.pathname,/\/deployments\/8\/statuses$/);
    return response([{id:1,state:'success',created_at:'2026-12-01T00:00:00Z'},
      {id:2,state:'inactive',created_at:'2026-12-02T00:00:00Z'}]);
  });
  assert.equal(requests.length,4);
  assert.equal(r.changes.files[0].previousPath,'old.md');
  assert.match(r.checks.runs[0].url,/actions\/runs\/7$/);
  assert.equal(r.deployments.records[0].statuses.latestObserved.state,'inactive');
});
test('foreign commits cannot qualify as workflow or deployment evidence',async()=>{
  const r=await inspectRelease(input,mock(compare(),{total_count:1,workflow_runs:[{...run,head_sha:base}]},
    [{id:8,sha:base,environment:'staging'}]));
  assert.equal(r.checks.state,'unavailable');
  assert.equal(r.deployments.state,'unavailable');
});
test('missing data, rate limits and malformed upstream responses are distinguished from empty results',async()=>{
  const r=await inspectRelease(input,async raw=>{
    if(raw.includes('/compare/'))return new Response('rate limited',{status:403,headers:{'x-ratelimit-remaining':'0'}});
    if(raw.includes('/actions/runs'))return new Response('not found',{status:404});
    return response({unexpected:true});
  });
  assert.equal(r.changes.reason,'GitHub rate limit reached');
  assert.equal(r.checks.reason,'GitHub HTTP 404');
  assert.equal(r.deployments.state,'unavailable');
});
test('rejects links and path tricks before fetching',async()=>{
  for(const repo of ['https://github.com/example/repo','example/..','example/%2e','example/repo?x=y'])
    await assert.rejects(inspectRelease({...input,repo},()=>assert.fail('must not fetch')),/40-character/);
});
test('surfaces pagination limits and diverged comparisons',async()=>{
  const r=await inspectRelease(input,mock({...compare(),status:'diverged',behind_by:2,
    files:Array.from({length:300},(_,i)=>({filename:'file'+i,status:'added',additions:1,deletions:0}))},
    {total_count:31,workflow_runs:[run]}));
  assert.equal(r.changes.possiblyTruncated,true);
  assert.equal(r.checks.possiblyTruncated,true);
  assert.match(renderRelease(r),/merge base/);
});
