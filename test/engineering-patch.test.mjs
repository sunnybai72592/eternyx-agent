import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createEngineeringWorkspace,ENGINEERING_CONSENT} from '../src/engineering-workspace.mjs';
import {checkEngineeringPatch} from '../src/engineering-patch.mjs';

async function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'engineering-review-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const git=(args,input)=>execFileSync('git',args,{cwd,input,encoding:'utf8'});
  git(['init','--quiet']);
  git(['config','core.autocrlf','false']);
  mkdirSync(join(cwd,'src'));
  const changes=[
    ['src/empty.md','','New file content\n'],
    ['src/clear.md','old content',''],
    ['src/unicode.md','α\r\nβ','γ\r\nδ']
  ];
  const files=changes.map(([path,content])=>({path,content}));
  for(const f of files)writeFileSync(join(cwd,f.path),f.content);
  git(['add','src']);
  const adapter={generate:async()=>JSON.stringify({changes:changes.map(([path,,content])=>({path,content}))})};
  const w=createEngineeringWorkspace({mode:'local-rehearsal',files,adapter});
  const {review}=await w.propose({objective:'Revise three selected files',paths:files.map(f=>f.path),consent:ENGINEERING_CONSENT});
  const request={id:review.id,reviewHash:review.reviewHash,confirmation:'APPROVE '+review.reviewHash};
  return {cwd,git,changes,w,review,request,check:()=>checkEngineeringPatch({cwd,...review})};
}

test('approved patch round trips through real Git with byte-exact text boundaries',async t=>{
  const {cwd,git,changes,w,review,request,check}=await fixture(t);
  assert.throws(()=>w.applyAndExport({...request,confirmation:'yes'}),/APPROVAL_REQUIRED/);
  const {bundle}=w.applyAndExport(request);
  assert.equal(bundle.reviewHash,review.reviewHash);
  const before=git(['ls-files','--stage']);
  assert.deepEqual(check(),{reviewHash:review.reviewHash,patchSha256:bundle.patchSha256,checkedFiles:3});
  assert.equal(git(['ls-files','--stage']),before);
  for(const [path,old] of changes)assert.equal(readFileSync(join(cwd,path),'utf8'),old);
  git(['apply','--index','--whitespace=nowarn','-'],bundle.patch);
  for(const [path,,after] of changes)assert.equal(git(['show',':'+path]),after);
  assert.throws(check,/PREIMAGE_MISMATCH/);
  assert.throws(()=>w.applyAndExport(request),/APPROVAL_REQUIRED/);
});
test('extra staged content and altered manifests invalidate preflight',async t=>{
  const {cwd,git,review,check}=await fixture(t);
  writeFileSync(join(cwd,'src/clear.md'),'extra\nold content');
  git(['add','src/clear.md']);
  assert.throws(check,/PREIMAGE_MISMATCH/);
  review.manifest.changes[0].after='modified';
  assert.throws(check,/REVIEW_MISMATCH/);
});
test('index validation rejects symlinks, missing entries and subdirectory invocation',async t=>{
  const {cwd,git,review,check}=await fixture(t);
  assert.throws(()=>checkEngineeringPatch({...review,cwd:join(cwd,'src')}),/REPOSITORY_ROOT/);
  git(['update-index','--force-remove','src/empty.md']);
  assert.throws(check,/PREIMAGE_MISMATCH/);
  const blob=git(['hash-object','-w','--stdin'],'old content').trim();
  git(['add','src/empty.md']);
  git(['update-index','--cacheinfo','120000,'+blob+',src/clear.md']);
  assert.throws(check,/PREIMAGE_MISMATCH/);
});
