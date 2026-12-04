import {resolveAppearance,validTheme,validAccent} from './presentation.js';
const $=id=>document.getElementById(id),show=(id,v)=>{$(id).textContent=typeof v==='string'?v:JSON.stringify(v,null,2);};
let token=null,enabled=false,busy=false,uncertain=false,record=null,capacity=null;
function appearance(){const p=resolveAppearance($('theme').value,$('accent').value,matchMedia('(prefers-color-scheme: light)').matches);document.documentElement.dataset.theme=p.theme;document.documentElement.dataset.accent=p.accent;}
try{const t=localStorage.getItem('eternyx-theme'),a=localStorage.getItem('eternyx-accent');$('theme').value=validTheme(t)?t:'system';$('accent').value=validAccent(a)?a:'violet';}catch{}
for(const id of ['theme','accent'])$(id).addEventListener('change',()=>{appearance();try{localStorage.setItem('eternyx-'+id,$(id).value);}catch{}});
matchMedia('(prefers-color-scheme: light)').addEventListener('change',appearance);appearance();
const examples=Object.freeze({
 inventory:{title:'Inventory demo',old:'Pipe',fresh:'Valve',updated:'Valve and seal',start:3,create:5,update:8,help:'Quantity is stock units (0–1,000,000).'},
 'task-progress':{title:'Project progress demo',old:'Archive notes',fresh:'Review design',updated:'Review design',start:100,create:25,update:100,help:'Quantity is integer task completion percentage (0–100).'},
 'service-capacity':{title:'Service capacity demo',old:'Legacy desk',fresh:'Consultation',updated:'Consultation',start:0,create:12,update:8,help:'Quantity is available service slots (0–1,000).'}
});
const sample=()=>{const s=examples[$('app-template').value];show('template-help',s.help);$('app-title').value=s.title;$('app-spec').value=JSON.stringify([{id:'old',label:s.old,quantity:s.start}],null,2);$('app-operations').value=JSON.stringify([{operation:'create',id:'new',label:s.fresh,quantity:s.create},{operation:'update',id:'new',label:s.updated,quantity:s.update,expectedRevision:1},{operation:'delete',id:'old',expectedRevision:1}],null,2);};
sample();
function controls(){
 const pending=['awaiting_review','running','cancelling'].includes(record?.state);
 const canEdit=enabled&&!busy&&!uncertain&&!pending;
 for(const id of ['app-template','app-title','app-spec','app-operations','prepare-app','load-sample'])$(id).disabled=!canEdit;
 const ready=enabled&&!busy&&!uncertain&&record?.state==='awaiting_review';
 $('confirm-app').disabled=!ready;
 $('execute-app').disabled=!ready||!$('confirm-app').checked;
 $('cancel-app').disabled=!enabled||busy||uncertain||!['awaiting_review','running','cancelling'].includes(record?.state);
 $('refresh-app').disabled=!token||busy;
 $('export-app').disabled=!enabled||busy||uncertain||record?.state!=='completed';
}
function select(r){
 record=r;$('confirm-app').checked=false;show('app-review',r??'No review.');
 const result=r?.state==='completed'?r.result:null;
 show('app-receipt',result??'No receipt.');
 const list=$('check-list');list.replaceChildren();
 show('evidence-summary',result?result.checks.length+' verified observations · disposable application removed.':'No verified result selected.');
 for(const check of result?.checks??[]){
  const node=document.createElement('div');node.className='summary-item';
  node.textContent=check.name+' · '+check.status;list.append(node);
 }
 controls();
}
async function post(path,body){
 const encoded=JSON.stringify(body);
 if(new TextEncoder().encode(encoded).length>65536)throw Error('Request exceeds 64 KiB');
 const response=await fetch('/api/engineering/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Token':token},body:encoded});
 const v=await response.json();if(!response.ok)throw Error(v.error||'REQUEST_FAILED');return v;
}
async function refresh(){
 const s=await post('status',{});enabled=s.enabled;capacity=s.capacity;uncertain=false;select(s.record);
 show('availability',enabled?'Enabled · synthetic local fixtures only.':'Locked. Set ETERNYX_ENGINEERING_REHEARSAL=1 before launching the local runtime.');
 show('app-status',enabled?'Engineering workspace ready.':'Application engineering disabled.');
}
async function action(fn){
 if(busy||!token)return;busy=true;controls();
 try{await fn();}
 catch(e){uncertain=true;$('confirm-app').checked=false;show('app-receipt','State uncertain. Refresh before taking any further action.');$('check-list').replaceChildren();show('evidence-summary','No verified result selected.');show('app-status',e.message+' — refresh state.');}
 finally{busy=false;controls();}
}
$('confirm-app').addEventListener('change',controls);
$('load-sample').addEventListener('click',sample);
$('app-template').addEventListener('change',()=>{show('template-help',examples[$('app-template').value].help+' Load sample to replace current draft.');});
$('app-form').addEventListener('submit',e=>{
 e.preventDefault();action(async()=>{
  const spec={title:$('app-title').value,items:JSON.parse($('app-spec').value),template:$('app-template').value},operations=JSON.parse($('app-operations').value);
  select(await post('prepare',{eventId:crypto.randomUUID(),spec,operations}));show('app-status','Review prepared. No execution yet.');
 });
});
$('execute-app').addEventListener('click',()=>{
 if(!$('confirm-app').checked||record?.state!=='awaiting_review')return;
 action(async()=>{const r=record;show('app-status','Running local application acceptance.');select(await post('execute',{id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash}));show('app-status','Application acceptance: '+record.state+'.');});
});
$('cancel-app').addEventListener('click',()=>action(async()=>{select(await post('cancel',{id:record.id}));show('app-status','Application review: '+record.state+'.');}));
$('refresh-app').addEventListener('click',()=>action(refresh));
$('export-app').addEventListener('click',()=>action(async()=>{
 const r=record;if(r?.state!=='completed')return;
 const pkg=await post('export',{id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash});
 if(pkg.reviewHash!==r.reviewHash||pkg.receipt?.resultHash!==r.result.resultHash||!/^[a-f0-9]{64}$/.test(pkg.packageHash))throw Error('Package review mismatch');
 const url=URL.createObjectURL(new Blob([JSON.stringify(pkg,null,2)+'\n'],{type:'application/json'}));
 try{const a=document.createElement('a');a.href=url;a.download='eternyx-app-'+pkg.packageHash.slice(0,12)+'.json';document.body.append(a);a.click();a.remove();}
 finally{setTimeout(()=>URL.revokeObjectURL(url),1000);}
 show('app-status','Verified source package prepared: '+pkg.packageHash.slice(0,12)+'.');
}));
try{const response=await fetch('/api/session');if(!response.ok)throw Error();const s=await response.json();if(s.accountPreview||typeof s.token!=='string')throw Error();token=s.token;await refresh();}
catch{token=null;show('availability','Workspace unavailable.');show('app-status','Local runtime unavailable.');}
controls();
