import assert from 'node:assert/strict';
import { launchTestDriver, startTestBrowser } from './helpers/browser-driver.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startLocalWeb } from '../src/local-web.mjs';
import {mkdtempSync,rmSync,realpathSync} from 'node:fs';
import {openEngineeringRegistry} from '../src/engineering-registry.mjs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openOperatingCycles} from '../src/operating-cycles.mjs';
import {operatingCycleScope} from '../src/operations-api.mjs';

const enabled = process.env.GITHUB_ACTIONS === 'true' || process.env.ETERNYX_BROWSER_TEST === '1';
test('Chrome operator reviews, authorizes and cancels at desktop and phone widths', { skip: !enabled, timeout: 150000 }, async t => {
  const dir=mkdtempSync(join(tmpdir(),'cycle-browser-')),path=join(dir,'cycles.sqlite');
  let time=1000,store=null,web=null;
  const registry=openEngineeringRegistry({mode:'local-rehearsal',directory:realpathSync(dir),scope:{actor:'local-operator',tenant:'local'}});
  t.after(async()=>{try{await web?.close();}finally{store?.close();registry.close();rmSync(dir,{recursive:true,force:true});}});
  const reopen=async()=>{store=openOperatingCycles(path,{mode:'offline-review',scope:operatingCycleScope(),clock:()=>time});web=await startLocalWeb({port:0,cycleStore:store,engineeringEnabled:true,engineeringRegistry:registry,engineeringPipelineAdapter:{generate:async()=>JSON.stringify({changes:[{path:'src/count.mjs',content:'export const count = 2;\n'}]})}});};
  await reopen();
  async function request(endpoint,path,method,body,budget,signal){
    const response=await fetch(endpoint+path,{
      method,headers:{'Content-Type':'application/json'},body:body&&JSON.stringify(body),
      signal:signal?AbortSignal.any([signal,AbortSignal.timeout(budget)]):AbortSignal.timeout(budget)
    }).catch(err=>{throw Error('WebDriver '+method+' '+path+' failed within '+budget+'ms',{cause:err});});
    const {value}=await response.json();
    if(!response.ok)throw Error(value?.message??'WebDriver command failed');
    return value;
  }
  const {driver,endpoint,sessionId}=await startTestBrowser(
    ()=>launchTestDriver('chromedriver',['--port=0']),
    async endpoint=>{
      const value=await request(endpoint,'/session','POST',{capabilities:{alwaysMatch:{
        browserName:'chrome','goog:chromeOptions':{args:['--headless=new','--disable-dev-shm-usage','--disable-background-networking']}
      }}},25000,t.signal);
      return value.sessionId;
    },
    {signal:t.signal,onRetry:error=>t.diagnostic('Browser bootstrap failed; cleaned up and retrying once: '+error.message)}
  );
  t.after(()=>driver.stop());
  const deadline=performance.now()+55000;
  async function command(path,method='POST',body){
    const remaining=Math.floor(deadline-performance.now());
    if(method!=='DELETE'&&remaining<=0)throw Error('Browser acceptance deadline exceeded');
    const budget=method==='DELETE'?3000:Math.min(10000,remaining);
    return request(endpoint,path,method,body,budget,method==='DELETE'?null:t.signal);
  }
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
      await wait("return !document.querySelector('#review-button').disabled");
      const stage = "document.querySelector('#mission-steps [aria-current=step]')";
      assert.equal(await script("return "+stage+".textContent"),'1. Prepare');
      assert.equal(await script("const panel=document.querySelector('.mission-progress');return panel.scrollWidth<=panel.clientWidth"),true);
      await activate('#review-button',true);
      await wait("return "+stage+"?.textContent === '2. Review & authorize'");
      assert.equal(await script("return document.querySelector('#execute').disabled"),true);
      await activate('#cancel',true);
      await wait("return document.querySelector('#mission-progress-status').textContent.startsWith('Review cancelled')");
      assert.equal(await script("return "+stage+".textContent"),'1. Prepare');
      await activate('#review-button',true);
      await wait("return !document.querySelector('#confirmation').disabled");
      await activate('#confirmation');
      assert.equal(await script("return "+stage+".textContent"),'2. Review & authorize');
      await activate('#execute',true);
      await wait("return document.querySelector('#mission-progress-status').textContent.startsWith('1 of 1 task receipts reported verified')");
      assert.equal(await script("return "+stage+".textContent"),'4. Inspect receipts');
      assert.equal(await script("return JSON.parse(document.querySelector('#output').textContent).receipts[0].output.sum"),45);
      if (width === 390) {
        await activate('#open-workspace-drawer');
        await wait("return document.querySelector('#workspace-drawer')?.open === true");
        await activate('#workspace-drawer[open] a[href="/operations"]');
      } else {
        await activate('aside nav[aria-label="Workspace"] a[href="/operations"]');
      }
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
    // Check the launcher after the existing desktop/phone operations run.
    for(const [width,columns] of [[1280,4],[390,2]]){
      await command(session+'/window/rect','POST',{width,height:850});
      await command(session+'/url','POST',{url:web.origin});
      await wait("return document.querySelector('#connection')?.textContent === 'Online'");
      assert.equal(await script("return getComputedStyle(document.querySelector('.launcher-grid')).gridTemplateColumns.split(' ').length"),columns);
      assert.equal(await script("const nav=document.querySelector('.launcher-grid');return nav.scrollWidth<=nav.clientWidth"),true);
      await activate('#launcher-customize',true);
      assert.equal(await script("return document.querySelector('#personalization').parentElement.open && document.activeElement.id==='theme'"),true);
      assert.equal(await script("return getComputedStyle(document.querySelector('.mobile-nav')).display"),width===390?'grid':'none');
      if(width===390){
        assert.equal(await script("const shell=document.querySelector('.shell'),nav=document.querySelector('.mobile-nav'); return shell.getBoundingClientRect().bottom <= nav.getBoundingClientRect().top && [...nav.querySelectorAll('a span')].every(el=>getComputedStyle(el).display!=='none')"),true);
        await activate('.mobile-nav a[href="#chat"]');
        await wait("return document.querySelector('.mobile-nav [aria-current]')?.hash==='#chat'");
        await activate('.mobile-nav a[href="#home"]');
        await wait("return document.querySelector('.mobile-nav [aria-current]')?.hash==='#home'");
        await activate('.mobile-nav a[href="#quick-launch"]');
        await wait("return document.querySelector('.mobile-nav [aria-current]')?.hash==='#quick-launch'");
      }
      await activate('.launcher a[href="#chat"]',true);
      assert.equal(await script("return location.hash"),'#chat');
      await activate('.launcher a[href="/operations"]',true);
      await wait("return document.querySelector('#status')?.textContent === 'Local runtime ready.'");
    }
    // Exercise actual cycle controls in the same browser session. Never retry
    // assertions. A new server issues a new local session token after reopening.
    await command(session+'/window/rect','POST',{width:1280,height:850});
    await activate('#submit-cycle',true);
    await wait("return !document.querySelector('#confirm').disabled");
    const pending=await script("return JSON.parse(document.querySelector('#review').textContent)");
    assert.equal(pending.state,'awaiting_review');assert.equal(pending.result,null);
    await activate('#confirm');
    assert.equal(await script("return document.querySelector('#confirm').checked"),true);
    await web.close();store.close();await reopen();
    await command(session+'/window/rect','POST',{width:390,height:850});
    await command(session+'/url','POST',{url:web.origin+'/operations'});
    await wait("return document.querySelector('#status').textContent === 'Local runtime ready.'");
    await activate('#cycle-list button',true);
    await wait("return !document.querySelector('#confirm').disabled");
    const reopened=await script("return JSON.parse(document.querySelector('#review').textContent)");
    assert.equal(reopened.reviewHash,pending.reviewHash);assert.equal(reopened.eventId,pending.eventId);
    assert.equal(await script("return document.querySelector('#confirm').checked"),false);
    assert.equal(await script("return document.querySelector('#approve').disabled"),true);
    await activate('#confirm');await activate('#approve',true);
    await wait("return !document.querySelector('#refresh-cycles').disabled && document.querySelector('#review').textContent.includes('\"completed\"')");
    const cycle=await script("return JSON.parse(document.querySelector('#result').textContent)");
    assert.equal(cycle.workflow.selectedCount,4);assert.equal(cycle.externalActions,false);
    await activate('#submit-cycle',true);await wait("return !document.querySelector('#confirm').disabled");
    await activate('#confirm');time+=300000;
    await activate('#approve',true);
    await wait("return document.querySelector('#status').textContent === 'CYCLE_INACTIVE'");
    assert.equal(await script("return document.querySelector('#confirm').checked"),false);
    assert.equal(await script("return document.querySelector('#approve').disabled"),true);
    await activate('#refresh-cycles',true);await wait("return !document.querySelector('#refresh-cycles').disabled && document.querySelector('#cycle-list').textContent.includes('expired')");
    // Select the second history entry explicitly: no stale completed receipt.
    await activate('#cycle-list > div:nth-child(2) button',true);
    await wait("return !document.querySelector('#refresh-cycles').disabled && document.querySelector('#review').textContent.includes('\"expired\"')");
    assert.equal(await script("return document.querySelector('#result').textContent.includes('No execution receipt')"),true);
    assert.equal(await script("return document.querySelector('#approve').disabled"),true);
    // Application engineering uses the same verified browser session.
    await command(session+'/url','POST',{url:web.origin+'/engineering'});
    await wait("return document.querySelector('#app-status')?.textContent === 'Engineering workspace ready.'");
    assert.equal(await script("return document.querySelector('#execute-app').disabled"),true);
    await activate('#prepare-app',true);
    await wait("return !document.querySelector('#confirm-app').disabled");
    const appReview=await script("return JSON.parse(document.querySelector('#app-review').textContent)");
    assert.equal(appReview.state,'awaiting_review');assert.equal(appReview.result,null);
    await activate('#confirm-app');await activate('#execute-app',true);
    await wait("return document.querySelector('#app-status').textContent === 'Application acceptance: completed.'");
    const appReceipt=await script("return JSON.parse(document.querySelector('#app-receipt').textContent)");
    assert.equal(appReceipt.checks.at(-1).name,'independent-crud-ledger');
    assert.equal(appReceipt.externalActions,false);
    await command(session+'/window/rect','POST',{width:1280,height:850});
    await activate('#prepare-app',true);
    await wait("return !document.querySelector('#confirm-app').disabled");
    assert.equal(await script("return document.querySelector('#app-receipt').textContent"),'No receipt.');
    await activate('#cancel-app',true);
    await wait("return document.querySelector('#app-status').textContent === 'Application review: cancelled.'");
    assert.equal(await script("return document.querySelector('#execute-app').disabled"),true);
    // Real DOM-built custom schema and the same exact approval controls.
    assert.equal(await script("return document.querySelectorAll('[data-entity]').length"),2);
    assert.ok((await script("return document.querySelector('#relationship-summary').textContent")).includes('tasks.project'));
    await activate('#prepare-relational',true);
    await wait("return document.querySelector('#app-status').textContent === 'Relational review prepared. No execution yet.'");
    assert.equal(await script("return JSON.parse(document.querySelector('#app-review').textContent).manifest.schema"),'eternyx-relational-app-review-v1');
    await activate('#confirm-app');await activate('#execute-app',true);
    await wait("return document.querySelector('#app-status').textContent === 'Application acceptance: completed.'");
    assert.equal(await script("return JSON.parse(document.querySelector('#app-receipt').textContent).foreignKeyViolations"),0);
    assert.equal(await script("return document.querySelector('#export-app').disabled"),false);
    // Project workbench keeps source inert and renders its distinct release evidence.
    await activate('#prepare-project',true);
    await wait("return document.querySelector('#app-status').textContent === 'Project review prepared. No execution yet.'");
    assert.ok((await script("return document.querySelector('#project-impact').textContent")).includes('src/app.mjs'));
    assert.equal(await script("return document.querySelector('#project-before').textContent"),'export const count = 1;\n');
    assert.equal(await script("return document.querySelector('#project-after').textContent"),'export const count = 2;\n');
    await activate('#confirm-app');await activate('#execute-app',true);
    await wait("return document.querySelector('#app-status').textContent === 'Application acceptance: completed.' && !document.querySelector('#advance-project').disabled");
    assert.ok((await script("return document.querySelector('#evidence-summary').textContent")).includes('Release gate: passed'));
    await activate('#advance-project',true);
    assert.equal(await script("return document.querySelector('#project-revision').value"),'2');
    assert.deepEqual(await script("return JSON.parse(document.querySelector('#project-changes').value)"),[]);
    await activate('#registry-preview',true);
    await wait("return document.querySelector('#registry-publication').textContent.includes('packageHash')");
    await script("const p=JSON.parse(document.querySelector('#registry-publication').textContent),i=document.querySelector('#registry-publish-confirm');i.value='PUBLISH '+p.packageHash;i.dispatchEvent(new Event('input',{bubbles:true}));");
    await activate('#registry-publish',true);
    await wait("return document.querySelector('#registry-status').textContent.includes('Published locally')");
    await activate('#registry-history-button',true);
    await wait("return document.querySelector('#registry-history-view').textContent.includes('packageHash')");
    await activate('#registry-inspect',true);
    await wait("return document.querySelector('#registry-detail').textContent.includes('eternyx-project-release-package-v1')");
    await activate('#pipeline-prepare',true);
    await wait("return document.querySelector('#pipeline-progress').textContent.includes('awaiting_plan')");
    for(const [verb,state] of [['START','awaiting_inference'],['INFER','awaiting_validation'],['VALIDATE','awaiting_final'],['FINALIZE','completed']]){
     await script("const q=JSON.parse(document.querySelector('#pipeline-review').textContent),i=document.querySelector('#pipeline-confirm');i.value=q.confirmation;i.dispatchEvent(new Event('input',{bubbles:true}));");
     await wait("return !document.querySelector('#pipeline-step').disabled");
     await activate('#pipeline-step',true);
     await wait("return document.querySelector('#pipeline-progress').textContent.includes('State: "+state+" ')");
    }
    assert.equal(await script("return JSON.parse(document.querySelector('#pipeline-result').textContent).receipt.published"),false);
    assert.equal(await script("return document.querySelector('#pipeline-export').disabled"),true);
    // Mobile-only shell: real pins, searchable groups and existing controls.
    await command(session+'/window/rect','POST',{width:390,height:850});
    await command(session+'/url','POST',{url:web.origin});
    await wait("return document.querySelector('#connection')?.textContent==='Online'");
    await activate('#open-workspace-drawer');
    assert.equal(await script("return document.querySelector('#workspace-drawer').open"),true);
    await activate('#workspace-pin-toggle');
    assert.equal(await script("return document.querySelector('#workspace-pins a')?.textContent"),'Manual mission');
    await command(session+'/url','POST',{url:web.origin});
    await activate('#open-workspace-drawer');
    assert.equal(await script("return document.querySelector('#workspace-pins a')?.hash"),'#manual');
    await activate('#workspace-pin-toggle');
    assert.equal(await script("return document.querySelector('#workspace-pins a')===null"),true);
    await activate('#drawer-open-settings');
    await wait("return document.querySelector('#workspace-settings').open");
    await script("const search=document.querySelector('#workspace-settings-search');search.value='appearance';search.dispatchEvent(new Event('input',{bubbles:true}));");
    assert.deepEqual(await script("return Array.from(document.querySelectorAll('.shell-setting:not([hidden])')).map(el=>el.dataset.setting)"),['appearance']);
    await activate('[data-setting="appearance"]',true);
    assert.equal(await script("return !document.querySelector('#workspace-settings').open && document.activeElement.id==='theme'"),true);
    assert.equal(await script("return document.querySelector('#chat-send').disabled"),true);
    await command(session+'/window/rect','POST',{width:1280,height:850});
    assert.equal(await script("return getComputedStyle(document.querySelector('.mobile-shell-controls')).display"),'none');
  } finally {
    try { await command(session,'DELETE'); }
    finally { await driver.stop(); }
  }
});
