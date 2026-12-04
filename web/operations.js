import {resolveAppearance,validTheme,validAccent} from './presentation.js';
const $=id=>document.getElementById(id),show=(id,v)=>{$(id).textContent=typeof v==='string'?v:JSON.stringify(v,null,2);};
let token=null,busy=false,queue=false,selected=null;
const samples={
 'compute.mission':{objective:'Sample calculation',tasks:[{id:'a',tool:'math.sum',input:{values:[12,25,8]}}]},
 'cyber.assess':{assetId:'sample',transport:'https',headers:{},controls:{}},
 'enterprise.analyze':{businessId:'synthetic-store',asOf:'2026-12-04',currency:'SAR',inventory:[{sku:'A',availableUnits:2,reorderPoint:3}],orders:[]},
 'commerce.reconcile':{sellerId:'synthetic-seller',settlementId:'sample',currency:'SAR',reportedPayoutMinor:0,orders:[],transactions:[]},
 'discovery.search':{sources:[{id:'a',title:'Sample',content:'Local intelligence'}],query:'intelligence',sourceIds:['a']},
 'perception.inspect':{format:'bmp24',base64:''}
};
function appearance(){const p=resolveAppearance($('theme').value,$('accent').value,matchMedia('(prefers-color-scheme: light)').matches);document.documentElement.dataset.theme=p.theme;document.documentElement.dataset.accent=p.accent;}
try{const t=localStorage.getItem('eternyx-theme'),a=localStorage.getItem('eternyx-accent');$('theme').value=validTheme(t)?t:'system';$('accent').value=validAccent(a)?a:'violet';}catch{}
for(const id of ['theme','accent'])$(id).addEventListener('change',()=>{appearance();try{localStorage.setItem('eternyx-'+id,$(id).value);}catch{}});
matchMedia('(prefers-color-scheme: light)').addEventListener('change',appearance);appearance();
function controls(){
 for(const id of ['capability','payload','prepare-button'])$(id).disabled=!token||busy;
 for(const id of ['priority','mission','submit-queue','refresh-queue','dispatch','recover'])$(id).disabled=!token||busy||!queue;
 const review=selected?.record?.state==='awaiting_review';
 $('confirm').disabled=busy||!review;$('approve').disabled=busy||!review||!$('confirm').checked;
 $('cancel').disabled=busy||!(review||(selected?.type==='queue'&&selected.record.state==='approved'));
 for(const b of $('queue-list').querySelectorAll('button'))b.disabled=busy;
}
function select(type,record){selected={type,record};$('confirm').checked=false;show('review',record);show('result',record.result??'No execution receipt for this selection.');controls();}
async function post(path,body){const encoded=JSON.stringify(body);if(new TextEncoder().encode(encoded).length>65536)throw Error('Request exceeds 64 KiB');const r=await fetch('/api/operations/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Token':token},body:encoded});const v=await r.json();if(!r.ok)throw Error(v.error||'REQUEST_FAILED');return v;}
async function action(fn){if(busy||!token)return;busy=true;controls();try{await fn();show('status','Operation returned. Inspect its state and receipt.');}catch(e){show('status',e.message); }finally{busy=false;controls();}}
const eventId=()=>crypto.randomUUID();
async function refreshQueue(){const {records}=await post('queue/list',{});const list=$('queue-list');list.replaceChildren();for(const r of records){const box=document.createElement('div');box.className='summary-item';const t=document.createElement('strong');t.textContent=r.manifest.graph.objective;const p=document.createElement('p');p.textContent=r.state+' · priority '+r.manifest.priority;const b=document.createElement('button');b.textContent='Inspect';b.type='button';b.className='secondary';b.addEventListener('click',()=>select('queue',r));box.append(t,p,b);list.append(box);}if(selected?.type==='queue'){const current=records.find(r=>r.id===selected.record.id);if(current)select('queue',current);}controls();}
$('confirm').addEventListener('change',controls);$('capability').addEventListener('change',()=>showInput());
function showInput(){$('payload').value=JSON.stringify(samples[$('capability').value]??{},null,2);}
$('mission').value=JSON.stringify(samples['compute.mission'],null,2);
$('prepare').addEventListener('submit',e=>{e.preventDefault();action(async()=>{select('kernel',await post('prepare',{eventId:eventId(),capability:$('capability').value,input:JSON.parse($('payload').value)}));});});
$('queue-form').addEventListener('submit',e=>{e.preventDefault();action(async()=>{select('queue',await post('queue/submit',{eventId:eventId(),priority:Number($('priority').value),mission:JSON.parse($('mission').value)}));await refreshQueue();});});
$('approve').addEventListener('click',()=>action(async()=>{if(!selected||!$('confirm').checked)return;const {type,record:r}=selected;const result=await post(type==='queue'?'queue/approve':'execute',{id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});select(type,result);show('result',result.result??result);if(type==='queue')await refreshQueue();}));
$('cancel').addEventListener('click',()=>action(async()=>{if(!selected)return;const {type,record}=selected;select(type,await post(type==='queue'?'queue/cancel':'cancel',{id:record.id}));if(type==='queue')await refreshQueue();}));
$('refresh-queue').addEventListener('click',()=>action(refreshQueue));
$('dispatch').addEventListener('click',()=>{if(confirm('Dispatch the highest-priority approved objective?'))action(async()=>{const r=await post('queue/dispatch',{confirmation:'DISPATCH_NEXT_APPROVED'});await refreshQueue();show('result',r);});});
$('recover').addEventListener('click',()=>{if(confirm('Mark expired running claims interrupted? Nothing will be retried.'))action(async()=>{const r=await post('queue/recover',{confirmation:'MARK_EXPIRED_CLAIMS_INTERRUPTED'});await refreshQueue();show('result',r);});});
try{const session=await(await fetch('/api/session')).json();token=session.token;const c=await post('catalog',{});queue=c.queueEnabled;for(const item of c.capabilities){const node=document.createElement('div');node.className='summary-item';node.textContent=item.id+' · '+item.mode;$('catalog').append(node);if(item.mode==='local-reviewed'){const o=document.createElement('option');o.value=item.id;o.textContent=item.id;$('capability').append(o);}}showInput();show('queue-state',queue?'Enabled · plaintext local database; explicit review required.':'Disabled. Configure ETERNYX_QUEUE_PATH before launching.');if(queue)await refreshQueue();show('status','Local runtime ready.');}catch{token=null;show('status','Local runtime unavailable.');}controls();
