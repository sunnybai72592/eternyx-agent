import {resolveAppearance,validTheme,validAccent} from './presentation.js';
const $=id=>document.getElementById(id),show=(id,v)=>{$(id).textContent=typeof v==='string'?v:JSON.stringify(v,null,2);};
let token=null,busy=false,queue=false,cycles=false,selected=null;
let samples = {};
const queueApproval=document.createElement('div'),queueApprovalLabel=document.createElement('label'),
 queueApprovalHint=document.createElement('pre'),queueApprovalInput=document.createElement('input');
queueApproval.hidden=true;
queueApprovalInput.id='queue-approval-command';queueApprovalInput.type='text';
queueApprovalInput.maxLength=72;queueApprovalInput.autocomplete='off';
queueApprovalInput.autocapitalize='none';queueApprovalInput.spellcheck=false;
queueApprovalInput.disabled=true;
queueApprovalInput.setAttribute('aria-describedby','queue-approval-instructions');
queueApprovalLabel.htmlFor=queueApprovalInput.id;
queueApprovalLabel.textContent='Type the exact approval command';
queueApprovalHint.id='queue-approval-instructions';
queueApproval.append(queueApprovalLabel,queueApprovalHint,queueApprovalInput);
$('confirm').closest('label').after(queueApproval);
const isQueueReview=()=>selected?.type==='queue'&&selected.record.state==='awaiting_review';
function expectedQueueApproval(){
 const hash=selected?.record?.reviewHash;
 return isQueueReview()&&typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash)?'APPROVE '+hash:null;
}
function canAuthorize(){
 if(selected?.record?.state!=='awaiting_review'||!$('confirm').checked)return false;
 if(!isQueueReview())return true;
 const expected=expectedQueueApproval();
 return expected!==null&&queueApprovalInput.value===expected;
}
function appearance(){const p=resolveAppearance($('theme').value,$('accent').value,matchMedia('(prefers-color-scheme: light)').matches);document.documentElement.dataset.theme=p.theme;document.documentElement.dataset.accent=p.accent;}
try{const t=localStorage.getItem('eternyx-theme'),a=localStorage.getItem('eternyx-accent');$('theme').value=validTheme(t)?t:'system';$('accent').value=validAccent(a)?a:'violet';}catch{}
for(const id of ['theme','accent'])$(id).addEventListener('change',()=>{appearance();try{localStorage.setItem('eternyx-'+id,$(id).value);}catch{}});
matchMedia('(prefers-color-scheme: light)').addEventListener('change',appearance);appearance();
function controls(){
 for(const id of ['capability','payload','prepare-button','recommend'])$(id).disabled=!token||busy;
 for(const id of ['priority','mission','submit-queue','refresh-queue','dispatch','recover'])$(id).disabled=!token||busy||!queue;
 for(const id of ['cycle-input','submit-cycle','refresh-cycles'])$(id).disabled=!token||busy||!cycles;
 const review=selected?.record?.state==='awaiting_review';
 const queueReview=isQueueReview(),command=expectedQueueApproval();
 queueApproval.hidden=!queueReview;
 queueApprovalInput.disabled=busy||command===null;
 queueApprovalHint.textContent=command===null?'No valid approval command for this selection.':'Enter '+command+' to authorize only this reviewed objective. Dispatch is separate.';
 $('confirm').disabled=busy||!review;$('approve').disabled=busy||!canAuthorize();
 $('cancel').disabled=busy||!(review||(selected?.type==='queue'&&['approved','running'].includes(selected.record.state)));
 for(const b of document.querySelectorAll('#queue-list button,#cycle-list button'))b.disabled=busy;
}
function select(type,record){selected={type,record};$('confirm').checked=false;queueApprovalInput.value='';show('review',record);show('result',record.result??'No execution receipt for this selection.');controls();}
async function post(path,body){const encoded=JSON.stringify(body);if(new TextEncoder().encode(encoded).length>65536)throw Error('Request exceeds 64 KiB');const r=await fetch('/api/operations/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Token':token},body:encoded});const v=await r.json();if(!r.ok)throw Error(v.error||'REQUEST_FAILED');return v;}
async function action(fn){if(busy||!token)return;busy=true;controls();try{await fn();show('status','Operation returned. Inspect its state and receipt.');}catch(e){$('confirm').checked=false;queueApprovalInput.value='';if(selected?.type==='cycle'){selected=null;show('review','Cycle state uncertain. Refresh history and inspect the exact record before authorizing again.');show('result','No selected cycle receipt.');}show('status',e.message); }finally{busy=false;controls();}}
const eventId=()=>crypto.randomUUID();
async function refreshQueue(){
 const [{records},{records:cancellations}]=await Promise.all([post('queue/list',{}),post('queue/cancellations',{})]);
 const ledger=new Map(cancellations.map(c=>[c.id,c]));
 const list=$('queue-list');list.replaceChildren();
 for(const r of records){
  const box=document.createElement('div');box.className='summary-item';
  const t=document.createElement('strong');t.textContent=r.manifest.graph.objective;
  const p=document.createElement('p');p.textContent=r.state+' · priority '+r.manifest.priority;
  const cancellation=ledger.get(r.id);
  if(cancellation){
   const c=document.createElement('p');c.className='queue-cancellation';
   c.dataset.state=cancellation.state;
   c.textContent='Cancellation '+cancellation.state+(cancellation.acknowledgedAt?' · acknowledged':' · not acknowledged');
   box.append(t,p,c);
  }else box.append(t,p);
  const b=document.createElement('button');b.textContent='Inspect';b.type='button';b.className='secondary';
  b.addEventListener('click',()=>select('queue',withCancellation(r,cancellation)));
  box.append(b);list.append(box);
 }
 if(selected?.type==='queue'){const current=records.find(r=>r.id===selected.record.id);if(current)select('queue',withCancellation(current,ledger.get(current.id)));}
 controls();
}
// The durable cancellation ledger is separate state from the objective record.
function withCancellation(record,cancellation){return cancellation?{...record,cancellation}:record;}
async function refreshCycles(){
 const {records}=await post('cycles/list',{}),list=$('cycle-list');list.replaceChildren();
 for(const r of records){
  const box=document.createElement('div');box.className='summary-item';
  const title=document.createElement('strong');title.textContent='Cycle '+r.sequence+' · '+r.state;
  const detail=document.createElement('p');detail.textContent=r.summary?r.summary.selectedCount+' selected · '+r.summary.deferredCount+' deferred · '+r.summary.changeCount+' finding comparisons':r.eventId;
  const button=document.createElement('button');button.type='button';button.className='secondary';button.textContent='Inspect cycle '+r.sequence;
  button.addEventListener('click',()=>action(async()=>select('cycle',await post('cycles/inspect',{eventId:r.eventId}))));
  box.append(title,detail,button);list.append(box);
 }
 if(selected?.type==='cycle')select('cycle',await post('cycles/inspect',{eventId:selected.record.eventId}));
 controls();
}
$('cycle-form').addEventListener('submit',e=>{e.preventDefault();action(async()=>{select('cycle',await post('cycles/submit',{eventId:eventId(),input:JSON.parse($('cycle-input').value)}));await refreshCycles();});});
$('refresh-cycles').addEventListener('click',()=>action(refreshCycles));
$('confirm').addEventListener('change',()=>{if(!$('confirm').checked)queueApprovalInput.value='';controls();});
queueApprovalInput.addEventListener('input',controls);
$('capability').addEventListener('change',()=>showInput());
function showInput(){$('payload').value=JSON.stringify(samples[$('capability').value]??{},null,2);show('recommendation','Optional: identify the operation from the exact JSON structure. No execution or approval.');}
$('payload').addEventListener('input',()=>show('recommendation','Input changed. Identify again if needed.'));
$('recommend').addEventListener('click',()=>action(async()=>{const r=await post('recommend',{input:JSON.parse($('payload').value)});show('recommendation',r.state==='suggested'?r.capability+' · '+r.reason:r.reason);if(r.state==='suggested')$('capability').value=r.capability;}));
$('prepare').addEventListener('submit',e=>{e.preventDefault();action(async()=>{select('kernel',await post('prepare',{eventId:eventId(),capability:$('capability').value,input:JSON.parse($('payload').value)}));});});
$('queue-form').addEventListener('submit',e=>{e.preventDefault();action(async()=>{select('queue',await post('queue/submit',{eventId:eventId(),priority:Number($('priority').value),mission:JSON.parse($('mission').value)}));await refreshQueue();});});
$('approve').addEventListener('click',()=>action(async()=>{if(!canAuthorize())return;const {type,record:r}=selected;const confirmation=type==='queue'?queueApprovalInput.value:'APPROVE '+r.reviewHash;const result=await post(type==='cycle'?'cycles/analyze':type==='queue'?'queue/approve':'execute',{...(type==='cycle'?{eventId:r.eventId}:{id:r.id}),reviewHash:r.reviewHash,confirmation});select(type,result);show('result',result.result??result);if(type==='queue')await refreshQueue();if(type==='cycle')await refreshCycles();}));
$('cancel').addEventListener('click',()=>action(async()=>{if(!selected)return;const {type,record}=selected;select(type,await post(type==='cycle'?'cycles/cancel':type==='queue'?'queue/cancel':'cancel',type==='cycle'?{eventId:record.eventId}:{id:record.id}));if(type==='queue')await refreshQueue();if(type==='cycle')await refreshCycles();}));
$('refresh-queue').addEventListener('click',()=>action(refreshQueue));
$('dispatch').addEventListener('click',()=>{if(confirm('Dispatch the highest-priority approved objective?'))action(async()=>{const r=await post('queue/dispatch',{confirmation:'DISPATCH_NEXT_APPROVED'});await refreshQueue();show('result',r);});});
$('recover').addEventListener('click',()=>{if(confirm('Mark expired running claims interrupted? Nothing will be retried.'))action(async()=>{const r=await post('queue/recover',{confirmation:'MARK_EXPIRED_CLAIMS_INTERRUPTED'});await refreshQueue();show('result',r);});});
try{const session=await(await fetch('/api/session')).json();token=session.token;const c=await post('catalog',{});queue=c.queueEnabled;cycles=c.cyclesEnabled;samples=c.examples;$('cycle-input').value=JSON.stringify(samples['workflow.prioritize'],null,2);$('mission').value=JSON.stringify(samples['compute.mission'],null,2);for(const item of c.capabilities){const node=document.createElement('div');node.className='summary-item';node.textContent=item.id+' · '+item.mode;$('catalog').append(node);if(item.mode==='local-reviewed'){const o=document.createElement('option');o.value=item.id;o.textContent=item.id;$('capability').append(o);}}showInput();show('queue-state',queue?'Enabled · plaintext local database; explicit review required.':'Disabled. Configure ETERNYX_QUEUE_PATH before launching.');if(queue)await refreshQueue();show('cycle-state',cycles?'Enabled · private plaintext local database · explicit review only.':'Disabled. Configure ETERNYX_CYCLES_PATH before launching.');if(cycles)await refreshCycles();show('status','Local runtime ready.');}catch{token=null;show('status','Local runtime unavailable.');}controls();
