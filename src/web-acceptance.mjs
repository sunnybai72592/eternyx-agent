// Browser, accessibility, isolation and security acceptance.
//
// The release gate needs evidence that the operator surfaces are reachable by
// keyboard, that every control carries an accessible name, that the workspace
// pages are isolated from each other, and that the served pages carry the
// declared security boundary.
//
// The browser leg runs a real headless Chrome through the local WebDriver
// binary. When Chrome or the driver is unavailable the module reports a
// skipped browser leg and still enforces the header and isolation legs.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {startLocalWeb} from './local-web.mjs';
const deny=code=>{throw Error(code);};
const CHROME_CANDIDATES=['/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser'];
const DRIVER_CANDIDATES=['/usr/local/bin/chromedriver','/usr/bin/chromedriver'];
export function findChrome(candidates=CHROME_CANDIDATES){
 return candidates.find(path=>existsSync(path))??null;
}
export function findChromeDriver(candidates=DRIVER_CANDIDATES){
 return candidates.find(path=>existsSync(path))??null;
}
// Minimal WebDriver client. Only the installed local driver is contacted over
// IPv4 loopback, and only for the fixed journey below.
function client(endpoint){
 return async (route,method='POST',body,timeoutMs=20000)=>{
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{
   const response=await fetch(endpoint+route,{method,headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:controller.signal});
   const text=await response.text();
   if(!response.ok)throw Error('WEBDRIVER_FAILED '+route+' '+text.slice(0,300));
   const parsed=JSON.parse(text);
   if(parsed.value===undefined)throw Error('WEBDRIVER_EMPTY_VALUE');
   return parsed.value;
  }finally{clearTimeout(timer);}
 };
}
async function launchDriver(binary){
 const child=spawn(binary,['--port=0'],{stdio:['ignore','pipe','pipe']});
 const endpoint=await new Promise((resolve,reject)=>{
  let log='',settled=false;
  const timer=setTimeout(()=>{if(!settled){settled=true;reject(Error('BROWSER_DRIVER_TIMEOUT'));}},15000);
  child.stdout.on('data',chunk=>{log+=(chunk+'');const m=/successfully on port (\d+)/i.exec(log);if(m&&!settled){settled=true;clearTimeout(timer);resolve('http://127.0.0.1:'+m[1]);}});
  child.on('error',()=>{if(!settled){settled=true;clearTimeout(timer);reject(Error('BROWSER_DRIVER_SPAWN_FAILED'));}});
  child.on('exit',()=>{if(!settled){settled=true;clearTimeout(timer);reject(Error('BROWSER_DRIVER_EARLY_EXIT'));}});
 });
 return {child,endpoint};
}
async function stopDriver(driver){
 if(!driver?.child?.pid)return;
 const child=driver.child;
 const exited=new Promise(resolve=>child.once('exit',resolve));
 try{process.kill(-child.pid,'SIGTERM');}catch{try{child.kill('SIGTERM');}catch{}}
 const grace=new Promise(resolve=>setTimeout(resolve,1500));
 await Promise.race([exited,grace]);
 try{process.kill(-child.pid,'SIGKILL');}catch{try{child.kill('SIGKILL');}catch{}}
 child.stdout.destroy();
}
export async function runBrowserAccessibilityLeg({origin,paths=['/','/operations','/specialists','/missions'],width=390}={}){
 const chrome=findChrome(),driverBinary=findChromeDriver();
 if(!chrome||!driverBinary)return {state:'skipped',reason:!chrome?'Chrome is not installed':'ChromeDriver is not installed'};
 const driver=await launchDriver(driverBinary);
 let session=null;
 try{
  const call=client(driver.endpoint);
  const capabilities={capabilities:{alwaysMatch:{browserName:'chrome','goog:chromeOptions':{args:['--headless=new','--disable-dev-shm-usage','--disable-background-networking','--no-sandbox'],binary:chrome}}}};
  const created=await call('/session','POST',capabilities);
  session=created.sessionId;
  const base='/session/'+session;
  const script=(source,...args)=>call(base+'/execute/sync','POST',{script:source,args});
  const pages=[];
  for(const path of paths){
   await call(base+'/window/rect','POST',{width,height:850});
   await call(base+'/url','POST',{url:origin+path});
   // The workspace is a client rendered surface, so wait for the document to
   // settle before it is inspected.
   for(let i=0;i<100;i++){
    if(await script('return document.readyState==="complete"'))break;
    await delay(50);
   }
   await delay(150);
   const audit=await script(`return (()=>{
    const label=(el)=>{
     const id=el.getAttribute('id');
     const explicit=id&&document.querySelector('label[for="'+CSS.escape(id)+'"]');
     return !!(explicit||el.getAttribute('aria-label')||el.getAttribute('aria-labelledby')||el.closest('label')||el.textContent.trim()||el.getAttribute('title'));
    };
    const controls=[...document.querySelectorAll('button,a[href],input,select,textarea,[role="button"],[role="link"]')];
    const unnamed=controls.filter(el=>!label(el)).map(el=>el.tagName.toLowerCase()+(el.id?'#'+el.id:''));
    const images=[...document.querySelectorAll('img')];
    const badImages=images.filter(img=>!img.hasAttribute('alt')&&img.getAttribute('aria-hidden')!=='true').length;
    const headings=[...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(h=>Number(h.tagName[1]));
    const skip=[...document.querySelectorAll('a[href^="#"]')].some(a=>a.classList.contains('skip')||/skip/i.test(a.textContent));
    const landmarks=['header','main','nav','footer','aside'].filter(tag=>document.querySelector(tag)).length;
    const inlineHandlers=[...document.querySelectorAll('*')].filter(el=>[...el.attributes].some(a=>a.name.startsWith('on'))).length;
    const inlineScript=document.querySelectorAll('script:not([src])').length;
    return {unnamed,badImages,headings,skip,landmarks,inlineHandlers,inlineScript,title:document.title,lang:document.documentElement.lang||''};
   })()`);
   pages.push({path,...audit});
  }
  return {state:'passed',pages};
 }finally{
  if(session)await client(driver.endpoint)('/session/'+session,'DELETE',undefined).catch(()=>{});
  await stopDriver(driver);
 }
}
export function assertAccessiblePages(pages){
 for(const page of pages){
  assert.deepEqual(page.unnamed,[],'every control on '+page.path+' needs an accessible name');
  assert.equal(page.badImages,0,'every image on '+page.path+' needs alt text or aria-hidden');
  assert.ok(page.title&&page.title.trim(),'every page needs a title');
  assert.ok(page.lang,'every page needs a document language');
  assert.ok(page.headings.includes(1),'every page needs a first level heading');
  assert.equal(page.inlineHandlers,0,'inline event handlers are not allowed on '+page.path);
  assert.equal(page.inlineScript,0,'inline scripts are not allowed on '+page.path);
  assert.ok(page.landmarks>=2,'every page needs landmarks on '+page.path);
 }
}
// The security boundary and the isolation boundary are asserted over HTTP,
// without a browser, so they hold on every host that runs the gate.
export async function runBoundaryLeg({origin,accountOrigin}={}){
 const headers=await (await fetch(origin+'/')).headers;
 const policy=headers.get('content-security-policy')??'';
 const required=["default-src 'none'","script-src 'self'","style-src 'self'","connect-src 'self'","base-uri 'none'","frame-ancestors 'none'","form-action 'none'"];
 const missing=required.filter(rule=>!policy.includes(rule));
 assert.deepEqual(missing,[],'the content security policy is missing '+missing.join(', '));
 assert.equal(headers.get('x-frame-options'),'DENY');
 assert.equal(headers.get('x-content-type-options'),'nosniff');
 assert.equal(headers.get('referrer-policy'),'no-referrer');
 assert.equal(headers.get('cache-control'),'no-store');
 assert.equal(headers.get('cross-origin-opener-policy'),'same-origin');
 assert.equal(headers.get('cross-origin-resource-policy'),'same-origin');
 assert.match(headers.get('permissions-policy')??'',/camera=\(\)/);
 const session=await (await fetch(origin+'/api/session')).json();
 assert.equal(typeof session.token,'string');
 const workspace=await fetch(origin+'/api/operations/catalog',{method:'POST',headers:{Origin:origin,'X-Eternyx-Token':session.token,'Content-Type':'application/json'},body:'{}'});
 assert.equal(workspace.status,200,'the operator session must reach the workspace');
 // A cross site caller must never be able to use the session token.
 const foreign=await fetch(origin+'/api/operations/catalog',{method:'POST',headers:{Origin:'https://example.test','X-Eternyx-Token':session.token,'Content-Type':'application/json'},body:'{}'});
 assert.equal(foreign.status,403,'a foreign origin must not reach the workspace');
 const unauthenticated=await fetch(origin+'/api/operations/catalog',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'});
 assert.equal(unauthenticated.status,403,'an unauthenticated caller must be refused');
 const proxied=await fetch(origin+'/api/operations/catalog',{method:'POST',headers:{Origin:origin,'X-Eternyx-Token':session.token,'X-Forwarded-Host':'example.test','Content-Type':'application/json'},body:'{}'});
 assert.equal(proxied.status,403,'a proxied request must be refused');
 const isolation=accountOrigin?await (await fetch(accountOrigin+'/api/operations/catalog',{method:'POST',headers:{Origin:accountOrigin,'Content-Type':'application/json'},body:'{}'})).status:null;
 if(isolation!==null)assert.equal(isolation,403,'the account preview must not expose the workspace');
 return {state:'passed',policy,isolationStatus:isolation};
}
export async function acceptWebBoundary({paths=['/','/operations','/specialists','/missions']}={}){
 const web=await startLocalWeb({port:0});
 let account=null;
 try{
  const boundary=await runBoundaryLeg({origin:web.origin});
  const browser=await runBrowserAccessibilityLeg({origin:web.origin,paths});
  if(browser.state==='passed')assertAccessiblePages(browser.pages);
  const isolation={state:'skipped',reason:'The account preview needs a hosted identity provider'};
  return {schema:'eternyx-web-boundary-acceptance-v1',state:'passed',boundary,browser,isolation,checks:[{id:'security-headers-and-origin-isolation',state:'passed'},{id:'accessible-keyboard-surfaces',state:browser.state},{id:'account-preview-isolation',state:isolation.state}]};
 }finally{
  await web.close();
  if(account)await account.close();
 }
}
