// Local operator configuration only. This credential is never received from the browser.
const repositoryPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const routePattern = /^\/repos\/([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100})\/(?:compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}|actions\/runs|deployments(?:\/[1-9][0-9]*\/statuses)?)$/i;

export function scopedReleaseGitHub({repository,token}, fetcher=fetch) {
 if(typeof repository!=='string'||!repositoryPattern.test(repository)||['.','..'].includes(repository.split('/')[1])||
   typeof token!=='string'||!/^github_pat_[a-zA-Z0-9_]{20,250}$/.test(token))
  throw Error('INVALID_PRIVATE_RELEASE_CONFIG');
 const scope=repository.toLowerCase();
 return (raw, options={})=>{
  const url=new URL(raw), route=routePattern.exec(url.pathname);
  if(url.origin!=='https://api.github.com'||url.username||url.password||url.hash||!route||options.method!=='GET')
   throw Error('RELEASE_REQUEST_DENIED');
  const headers=new Headers(options.headers);
  headers.delete('Authorization');
  if(route[1].toLowerCase()===scope)headers.set('Authorization','Bearer '+token);
  return fetcher(url.href,{method:'GET',headers,signal:options.signal,redirect:'error'});
 };
}
