import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {buildStagingReleaseBundle,verifyStagingReleaseBundle,planStagingReleaseUpgrade,maxStagingManifestInput} from '../src/staging-release-bundle.mjs';

const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const cli=fileURLToPath(new URL('../src/staging-release-bundle-cli.mjs',import.meta.url));
function fixture(t){
 const cwd=mkdtempSync(join(tmpdir(),'eternyx-release-bundle-'));t.after(()=>rmSync(cwd,{force:true,recursive:true}));
 git(cwd,'init','--object-format=sha1','-q');
 git(cwd,'config','user.name','Fixture');git(cwd,'config','user.email','fixture@example.invalid');
 git(cwd,'config','core.autocrlf','false');
 mkdirSync(join(cwd,'staging'));
 const write=(path,s)=>writeFileSync(join(cwd,path),s);
 const save=()=>{git(cwd,'add','staging');git(cwd,'commit','-qm','Synthetic fixture');return git(cwd,'rev-parse','HEAD');};
 write('staging/worker.mjs','export default {};\n');
 write('staging/001-base.sql','CREATE TABLE test(id INTEGER);\n');
 const first=save();
 return {cwd,write,save,first};
}

test('release manifest is deterministic, pins the committed bytes, and exposes no content or workspace secrets',t=>{
 const f=fixture(t),a=buildStagingReleaseBundle(f.cwd,f.first);
 f.write('staging/worker.mjs','uncommitted-worker-secret');
 f.write('.env','uncommitted-account-secret');
 assert.deepEqual(buildStagingReleaseBundle(f.cwd),a);
 assert.deepEqual(verifyStagingReleaseBundle(f.cwd,a,a.manifestSha256),a);
 assert.match(a.manifestSha256,/^[a-f0-9]{64}$/);
 assert.equal(a.manifest.worker.path,'staging/worker.mjs');
 assert.equal(a.manifest.target.defaultPhase,'admission');
 assert.doesNotMatch(JSON.stringify(a),/uncommitted|CREATE TABLE|fixture@example/);
 assert.throws(()=>buildStagingReleaseBundle(f.cwd,'main'),/EXACT_COMMIT_REQUIRED/);
});

test('release verification rejects a changed payload, an extra field, or an untrusted hash',t=>{
 const f=fixture(t),manifest=buildStagingReleaseBundle(f.cwd);
 assert.throws(()=>verifyStagingReleaseBundle(f.cwd,manifest,'invalid'),/EXPECTED_RELEASE_HASH_REQUIRED/);
 assert.throws(()=>verifyStagingReleaseBundle(f.cwd,manifest,'f'.repeat(64)),/RELEASE_HASH_MISMATCH/);
 const changed=structuredClone(manifest);changed.manifest.worker.bytes++;
 assert.throws(()=>verifyStagingReleaseBundle(f.cwd,changed,manifest.manifestSha256),/RELEASE_CONTENT_MISMATCH/);
 assert.throws(()=>verifyStagingReleaseBundle(f.cwd,{...manifest,extra:true},manifest.manifestSha256),/RELEASE_CONTENT_MISMATCH/);
});

test('upgrade planning requires an ancestor and only lists new migrations after the unchanged prefix',t=>{
 const f=fixture(t),baseline=buildStagingReleaseBundle(f.cwd);
 const same=planStagingReleaseUpgrade(f.cwd,baseline,baseline.manifestSha256);
 assert.equal(same.plan.workerChanged,false);
 assert.deepEqual(same.plan.pendingMigrations,[]);
 f.write('staging/worker.mjs','export default {fetch(){return new Response("fixture");}};');
 f.write('staging/002-added.sql','ALTER TABLE test ADD COLUMN label TEXT;');
 const next=f.save();
 const plan=planStagingReleaseUpgrade(f.cwd,baseline,baseline.manifestSha256,next);
 assert.equal(plan.plan.targetRevision,next);
 assert.equal(plan.plan.workerChanged,true);
 assert.equal(plan.plan.activationAuthorized,false);
 assert.equal(plan.plan.liveDatabaseChecked,false);
 assert.equal(plan.plan.baselineRevision,f.first);
 assert.deepEqual(plan.plan.pendingMigrations.map(m=>m.path),['staging/002-added.sql']);
 const isolated=git(f.cwd,'commit-tree',git(f.cwd,'rev-parse','HEAD^{tree}'),'-m','Unrelated history');
 assert.throws(()=>planStagingReleaseUpgrade(f.cwd,baseline,baseline.manifestSha256,isolated),/BASELINE_NOT_ANCESTOR/);
 f.write('staging/001-base.sql','CREATE TABLE changed(id INTEGER);');
 assert.throws(()=>planStagingReleaseUpgrade(f.cwd,baseline,baseline.manifestSha256,f.save()),/RELEASE_MIGRATION_HISTORY_CHANGED/);
});

test('source validation rejects gapped migrations, oversized blobs, and symlink entries',t=>{
 const f=fixture(t);
 f.write('staging/003-gap.sql','SELECT 1;');
 assert.throws(()=>buildStagingReleaseBundle(f.cwd,f.save()),/INVALID_MIGRATION_CHAIN/);
 unlinkSync(join(f.cwd,'staging/003-gap.sql'));
 f.write('staging/worker.mjs','x'.repeat(256*1024+1));
 assert.throws(()=>buildStagingReleaseBundle(f.cwd,f.save()),/STAGING_OBJECT_SIZE_LIMIT/);
 const ref=git(f.cwd,'rev-parse','HEAD:staging/worker.mjs');
 git(f.cwd,'update-index','--cacheinfo','120000,'+ref+',staging/worker.mjs');
 git(f.cwd,'commit','-qm','Synthetic symlink entry');
 assert.throws(()=>buildStagingReleaseBundle(f.cwd),/STAGING_OBJECT_NOT_REGULAR_FILE/);
});

test('CLI emits portable JSON; it refuses oversized stdin and never echoes invalid input',t=>{
 const f=fixture(t);
 const cmd=(args,input)=>spawnSync(process.execPath,[cli,...args],{cwd:f.cwd,input,encoding:'utf8',timeout:15000});
 const build=cmd(['build']);
 assert.equal(build.status,0,build.stderr);
 const manifest=JSON.parse(build.stdout);
 const verified=cmd(['verify',manifest.manifestSha256],build.stdout);
 assert.equal(verified.status,0,verified.stderr);
 assert.deepEqual(JSON.parse(verified.stdout),manifest);
 assert.equal(JSON.parse(cmd(['plan',manifest.manifestSha256],build.stdout).stdout).plan.scope,'source-only');
 const tooBig=cmd(['verify',manifest.manifestSha256],'x'.repeat(maxStagingManifestInput+1));
 assert.equal(tooBig.status,1);
 assert.equal(tooBig.stdout,'');
 assert.match(tooBig.stderr,/^MANIFEST_INPUT_TOO_LARGE/);
 const invalid=cmd(['verify',manifest.manifestSha256],'private-not-json');
 assert.equal(invalid.status,1);
 assert.equal(invalid.stderr.trim(),'INVALID_MANIFEST_JSON');
});
