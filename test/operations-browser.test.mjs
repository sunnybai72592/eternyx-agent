import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startLocalWeb } from '../src/local-web.mjs';

const enabled = process.env.GITHUB_ACTIONS === 'true' || process.env.ETERNYX_BROWSER_TEST === '1';
test('Chrome operator reviews, authorizes and cancels at desktop and phone widths', { skip: !enabled, timeout: 60000 }, async t => {
  const web = await startLocalWeb({port: 0});
  t.after(() => web.close());
  const driver = spawn('chromedriver', ['--port=0'], {stdio: ['ignore','pipe','inherit']});
  const exit = once(driver,'close');
  t.after(async () => { driver.kill(); await exit; });
  const endpoint = await new Promise((resolve,reject) => {
    let log = '';
    driver.once('error',reject);
    driver.once('exit',() => reject(Error('ChromeDriver exited before reporting its port')));
    driver.stdout.on('data', chunk => {
      log = (log + chunk).slice(-4096);
      const match = /successfully on port (\d+)/i.exec(log);
      if (match) resolve('http://127.0.0.1:'+match[1]);
    });
  });
  async function command(path, method = 'POST', body) {
    const response = await fetch(endpoint+path, {
      method, headers:{'Content-Type':'application/json'}, body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    });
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
