import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const validEngineeringPath=p=>typeof p==='string'&&p.length<=160&&/^(src|web|test|docs)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.(?:mjs|js|jsx|ts|tsx|css|html|md|json)$/.test(p)&&!/(?:^|[\/._-])(?:secret|secrets|credentials|password|private|token|env|config)(?:[\/._-]|$)/i.test(p);

const sha256 = data => createHash('sha256').update(data).digest('hex');
const gitBlob = (text, algorithm) => createHash(algorithm)
  .update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex');

function hunkText(text, prefix) {
  if (!text) return {count:0, body:''};
  const lines = text.split('\n');
  const terminated = lines.at(-1) === '';
  if (terminated) lines.pop();
  const body = lines.map(line => prefix + line + '\n').join('');
  return {count:lines.length, body:body + (terminated ? '' : '\\ No newline at end of file\n')};
}

// Called with the exact internally approved manifest. No subprocess is required to export.
export function buildEngineeringPatch(manifest) {
  const parts = [];
  const files = [];
  for (const {path,before,after} of manifest.changes) {
    const old = hunkText(before,'-'), next = hunkText(after,'+');
    parts.push('diff --git a/'+path+' b/'+path+'\n--- a/'+path+'\n+++ b/'+path+'\n' +
      '@@ -'+(old.count ? 1 : 0)+','+old.count+' +'+(next.count ? 1 : 0)+','+next.count+' @@\n'+old.body+next.body);
    files.push({path, beforeSha256:sha256(before), afterSha256:sha256(after)});
  }
  const patch = parts.join('');
  return {format:'eternyx-engineering-patch-v1',reviewHash:sha256(JSON.stringify(manifest)),files,patch,patchSha256:sha256(patch)};
}

// The repository is selected by the local operator. The manifest must be the one they reviewed.
export function checkEngineeringPatch({cwd,manifest,reviewHash}) {
  if (!manifest || !Array.isArray(manifest.changes) || manifest.changes.length < 1 ||
      manifest.changes.length > 3 || typeof cwd !== 'string' || !cwd ||
      !/^[a-f0-9]{64}$/.test(reviewHash) || sha256(JSON.stringify(manifest)) !== reviewHash) throw Error('PATCH_REVIEW_MISMATCH');
  const seen = new Set();
  for (const change of manifest.changes) {
    if (!change || !validEngineeringPath(change.path) || seen.has(change.path.toLowerCase()) ||
        ![change.before,change.after].every(text => typeof text === 'string' && text.isWellFormed() &&
          !text.includes('\0') && Buffer.byteLength(text)<=16384) || change.before === change.after ||
        change.beforeHash !== sha256(JSON.stringify(change.before)) ||
        change.afterHash !== sha256(JSON.stringify(change.after))) throw Error('INVALID_PATCH_CHANGE');
    seen.add(change.path.toLowerCase());
  }
  const bundle = buildEngineeringPatch(manifest);
  function git(args, input) {
    const r = spawnSync('git',['--no-replace-objects','-c','core.fsmonitor=false',...args],{cwd,input,encoding:'utf8',timeout:5000,maxBuffer:262144,
      env:{PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, GIT_OPTIONAL_LOCKS:'0', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'}});
    if (r.status !== 0) throw Error('PATCH_INDEX_CHECK_FAILED');
    return r.stdout;
  }
  if (git(['rev-parse','--show-prefix']).trimEnd() !== '') throw Error('PATCH_REQUIRES_REPOSITORY_ROOT');
  for (const {path,before} of manifest.changes) {
    const entry = git(['ls-files','--stage','-z','--',path]);
    const match = /^(100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([^\0]+)\0$/.exec(entry);
    if (!match || match[3] !== path ||
        gitBlob(before,match[2].length===64?'sha256':'sha1') !== match[2]) throw Error('PATCH_INDEX_PREIMAGE_MISMATCH');
  }
  git(['apply','--cached','--check','--whitespace=nowarn','-'],bundle.patch);
  return {reviewHash,patchSha256:bundle.patchSha256,checkedFiles:bundle.files.length};
}
