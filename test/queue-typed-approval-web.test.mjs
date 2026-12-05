import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {startLocalWeb} from '../src/local-web.mjs';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {resolveAppearance,validTheme,validAccent} from '../web/presentation.js';

class Element {
 listeners=new Map();
 children=[];
 value='';
 checked=false;
 textContent='';
 addEventListener(event,fn){this.listeners.set(event,fn);}
 trigger(event){return this.listeners.get(event)?.({preventDefault(){}});}
 append(...nodes){
  this.children.push(...nodes);
  if(this.value===''&&nodes[0]?.value)this.value=nodes[0].value;
 }
 after(node){this.inserted=node;}
 closest(){return this;}
 setAttribute(){}
 replaceChildren(...nodes){this.children=nodes;}
}
async function until(predicate){
 for(let attempt=0;attempt<150;attempt++){if(predicate())return;await delay(5);}
 assert.fail('Timed out waiting for the local workspace');
}

test('Operations requires exact typed approval only for the selected persistent objective',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'typed-queue-'));
 const store=openObjectiveQueue(join(dir,'queue.sqlite'),{mode:'local-rehearsal'});
 const scope=store.scope({actor:'local-operator',tenant:'local'});
 const server=await startLocalWeb({port:0,queueStore:store});
 t.after(async()=>{try{await server.close();}finally{store.close();rmSync(dir,{recursive:true,force:true});}});
 const html=await(await fetch(server.origin+'/operations')).text();
 const nodes=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
 const by=id=>nodes.get(id),writes=[];
 const script=await(await fetch(server.origin+'/operations.js')).text();
 await runInNewContext('(async()=>{'+script.replace(/^import [^\n]+\n/,'')+'\n})()',{
  document:{documentElement:{dataset:{}},getElementById:by,querySelectorAll:()=>[],createElement:()=>new Element()},
  resolveAppearance,validTheme,validAccent,TextEncoder,crypto,
  localStorage:{getItem:()=>null,setItem(){}},
  matchMedia:()=>({matches:false,addEventListener(){}}),
  fetch:async(path,opts)=>{
   if(path.endsWith('/queue/approve'))writes.push(JSON.parse(opts.body));
   return fetch(server.origin+path,{...opts,headers:{...opts?.headers,Origin:server.origin}});
  }
 });
 assert.equal(by('status').textContent,'Local runtime ready.');
 const wrapper=by('confirm').inserted,input=wrapper.children.at(-1);
 assert.equal(wrapper.hidden,true);
 by('priority').value='1';
 by('queue-form').trigger('submit');
 await until(()=>!input.disabled&&!wrapper.hidden);
 const first=JSON.parse(by('review').textContent);
 assert.equal(scope.inspect(first.id).state,'awaiting_review');
 assert.equal(by('approve').disabled,true);
 by('confirm').checked=true;by('confirm').trigger('change');
 assert.equal(by('approve').disabled,true);
 input.value='APPROVE';input.trigger('input');
 assert.equal(by('approve').disabled,true);
 await by('approve').trigger('click');
 assert.deepEqual(writes,[]);
 input.value='APPROVE '+first.reviewHash;input.trigger('input');
 assert.equal(by('approve').disabled,false);

 // A fresh review must discard the previous command and checkbox.
 by('queue-form').trigger('submit');
 await until(()=>!input.disabled&&JSON.parse(by('review').textContent).id!==first.id);
 const second=JSON.parse(by('review').textContent);
 assert.equal(input.value,'');
 assert.equal(by('confirm').checked,false);
 by('confirm').checked=true;by('confirm').trigger('change');
 input.value='APPROVE '+first.reviewHash;input.trigger('input');
 assert.equal(by('approve').disabled,true);
 input.value='APPROVE '+second.reviewHash;input.trigger('input');
 assert.equal(by('approve').disabled,false);
 await by('approve').trigger('click');
 assert.deepEqual(writes,[{id:second.id,reviewHash:second.reviewHash,confirmation:'APPROVE '+second.reviewHash}]);
 assert.equal(scope.inspect(first.id).state,'awaiting_review');
 assert.equal(scope.inspect(second.id).state,'approved');
 assert.equal(scope.inspect(second.id).result,null); // authorizing did not dispatch
 assert.equal(input.value,'');
 assert.equal(wrapper.hidden,true);

 // Ordinary transient Operations reviews retain their existing controls.
 by('prepare').trigger('submit');
 await until(()=>!by('confirm').disabled&&wrapper.hidden);
 by('confirm').checked=true;by('confirm').trigger('change');
 assert.equal(by('approve').disabled,false);
 await by('approve').trigger('click');
 assert.equal(JSON.parse(by('review').textContent).state,'completed');
 assert.equal(writes.length,1);
});
