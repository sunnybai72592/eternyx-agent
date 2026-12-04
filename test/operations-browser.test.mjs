import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startLocalWeb } from '../src/local-web.mjs';

const enabled = process.env.GITHUB_ACTIONS === 'true' || process.env.ETERNYX_BROWSER_TEST === '1';
test('Chrome operator reviews, authorizes and cancels at desktop and phone widths', { skip: !enabled, timeout: 75000 }, async t => {
  const web = await startLocalWeb({port: 0});
  t.after(() => web.close());
  // Own a process group on POSIX so a failed session cannot leave Chrome
  // descendants holding inherited pipes. Never signal unrelated processes.
  const grouped=process.platform!=='win32';
  const driver = spawn('chromedriver', ['--port=0'], {detached:grouped,stdio: ['ignore','pipe','inherit']});
  let ended=false;
  const exit=new Promise(resolve=>{
    driver.once('exit',()=>{ended=true;resolve();});
    driver.once('error',()=>{ended=true;resolve();});
  });
  const signalDriver=signal=>{
    if(!driver.pid)return;
    try{if(grouped)process.kill(-driver.pid,signal);else if(!ended)driver.kill(signal);}
    catch(e){if(e.code!=='ESRCH')throw e;}
  };
  t.after(async()=>{
    try{
      signalDriver('SIGTERM');
      await Promise.race([exit,delay(1500)]);
      signalDriver('SIGKILL');
      await Promise.race([exit,delay(1500)]);
      assert.ok(ended,'ChromeDriver did not exit after termination');
    }finally{driver.stdout?.destroy();driver.unref();}
  });
  const endpoint = await new Promise((resolve,reject) => {
    let log = '';
    const timer=setTimeout(()=>finish(Error('ChromeDriver startup timed out')),10000);
    const onError=e=>finish(e),onExit=()=>finish(Error('ChromeDriver exited before reporting its port'));
    function finish(err,value){
      clearTimeout(timer);driver.off('error',onError);driver.off('exit',onExit);driver.stdout.off('data',onData);
      // Continue draining stdout even after startup.
      driver.stdout.resume();
      if(err)reject(err);else resolve(value);
    }
    function onData(chunk){
      log=(log+chunk).slice(-4096);
      const match=/successfully on port (\d+)/i.exec(log);
      if(match)finish(null,'http://127.0.0.1:'+match[1]);
    }
    driver.once('error',onError);driver.once('exit',onExit);driver.stdout.on('data',onData);
  });
  const deadline=performance.now()+55000;
  async function command(path, method = 'POST', body) {
    const remaining=Math.floor(deadline-performance.now());
    if(method!=='DELETE'&&remaining<=0)throw Error('Browser acceptance deadline exceeded');
    const budget=method==='DELETE'?3000:Math.min(path==='/session'?25000:10000,remaining);
    const response = await fetch(endpoint+path, {
      method, headers:{'Content-Type':'application/json'}, body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(budget)
    }).catch(err=>{throw Error('WebDriver '+method+' '+path+' failed within '+budget+'ms',{cause:err});});
    const {value} = await response.json();
    if (!response.ok) throw Error(value?.message ?? 'WebDriver command failed');
    return value;
  }
  const {sessionId} = await command('/session','POST',{capabilities:{alwaysMatch:{
    browserName:'chrome','goog:chromeOptions':{args:['--headless=new','--disable-dev-shm-usage','--disable-background-networking']}
  }}});
  const session = '/session/'+sessionId;
  try {
    const script = (source,...args) => command(session+'/execute/sync','POST',{script:source,args});
    const wait = async source => {
      for(let i=0;i<100;i++) {
        if(await script(source)) return;
        await delay(50);
      }
      assert.fail('Timed out waiting for '+source);
    };
    async function activate(selector, keyboard = false) {
      const element = await command(session+'/element','POST',{using:'css selector',value:selector});
      const id = element['element-6066-11e4-a52e-4f735466cecf'];
      await command(session+'/element/'+id+(keyboard?'/value':'/click'),'POST',keyboard?{text:'\uE007'}:{});
    }
    for (const width of [1280,390]) {
      await command(session+'/window/rect','POST',{width,height:850});
      await command(session+'/url','POST',{url:web.origin});
      await activate('a[href="/operations"]');
      await wait("return document.querySelector('#status')?.textContent === 'Local runtime ready.'");
      assert.equal(await script("return document.querySelector('#approve').disabled"),true);
      await activate('#prepare-button',true);
      await wait("return !document.querySelector('#confirm').disabled");
      await activate('#confirm');
      await activate('#approve',true);
      await wait("return document.querySelector('#review').textContent.includes('\"completed\"')");
      const receipt = await script("return JSON.parse(document.querySelector('#result').textContent)");
      assert.equal(receipt.output.receipts[0].output.sum,45);
      await activate('#prepare-button',true);
      await wait("return !document.querySelector('#confirm').disabled");
      assert.equal(await script("return document.querySelector('#result').textContent.includes('No execution receipt')"),true);
      await activate('#cancel',true);
      await wait("return document.querySelector('#review').textContent.includes('\"cancelled\"')");
      assert.equal(await script("return document.querySelector('#approve').disabled"),true);
    }
  } finally { await command(session,'DELETE'); }
});
