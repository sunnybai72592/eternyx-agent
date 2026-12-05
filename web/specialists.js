import {resolveAppearance,validTheme,validAccent} from './presentation.js';
const $=id=>document.getElementById(id),show=(id,v)=>{$(id).textContent=typeof v==='string'?v:JSON.stringify(v,null,2);};
let token=null,enabled=false,busy=false,selection=null,sourceRecords=[],records=[];
function appearance(){const p=resolveAppearance($('theme').value,$('accent').value,matchMedia('(prefers-color-scheme: light)').matches);document.documentElement.dataset.theme=p.theme;document.documentElement.dataset.accent=p.accent;}
try{const t=localStorage.getItem('eternyx-theme'),a=localStorage.getItem('eternyx-accent');$('theme').value=validTheme(t)?t:'system';$('accent').value=validAccent(a)?a:'violet';}catch{}
for(const id of ['theme','accent'])$(id).addEventListener('change',()=>{appearance();try{localStorage.setItem('eternyx-'+id,$(id).value);}catch{}});
matchMedia('(prefers-color-scheme: light)').addEventListener('change',appearance);appearance();
async function post(action,body){
 const r=await fetch('/api/specialists/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Token':token},body:JSON.stringify(body)});
 const v=await r.json();if(!r.ok)throw Error(v.error||'Request denied');return v;
}
function controls(){
 const ready=enabled&&!busy,p=selection?.kind==='preview'&&selection.record.state==='awaiting_review',r=selection?.kind==='record'?selection.record:null,checked=$('confirm').checked;
 for(const id of ['refresh','input','preview'])$(id).disabled=!ready;
 $('source').disabled=!ready||!sourceRecords.length;$('example').disabled=$('source').disabled;
 $('history').disabled=!ready||!records.length;$('inspect').disabled=$('history').disabled;
 $('confirm').disabled=!ready||!(p||['awaiting_review','running'].includes(r?.state));
 $('retain').disabled=!ready||!p||!checked;$('execute').disabled=!ready||r?.state!=='awaiting_review'||!checked;
 $('cancel').disabled=$('execute').disabled;$('recover').disabled=!ready||r?.state!=='running'||!checked;
 $('assess').disabled=!ready||!r;$('verify').disabled=!ready||r?.state!=='completed';
}
function clear(){selection=null;$('confirm').checked=false;show('review','No selection.');show('result','No result.');controls();}
function display(kind,r,input=null){
 selection={kind,record:r,input};$('confirm').checked=false;show('review',{state:r.state,reviewHash:r.reviewHash,retentionHash:r.retentionHash,manifest:r.manifest});show('result',r.result??'No result.');controls();
}
function options(id,values,make){const el=$(id),previous=el.value;el.replaceChildren();for(const v of values){const o=document.createElement('option');const [value,label]=make(v);o.value=value;o.textContent=label;el.append(o);}if([...el.options].some(o=>o.value===previous))el.value=previous;}
async function refresh(){
 const [s,h]=await Promise.all([post('sources',{}),post('list',{})]);sourceRecords=s.records.filter(r=>r.kind==='note');records=h.records;
 options('source',sourceRecords,r=>[r.id,r.title+' · r'+r.revision]);show('sources',s.records);
 options('history',records,r=>[r.eventId,r.eventId+' · '+r.state]);controls();
}
async function run(fn){if(busy||!enabled)return;busy=true;controls();try{await fn();show('specialist-status','Local specialist workspace ready.');}catch(e){clear();show('specialist-status','Request refused or uncertain: '+e.message+'. Refresh history before taking another action.');}finally{busy=false;controls();}}
$('input').addEventListener('input',clear);$('history').addEventListener('change',clear);$('confirm').addEventListener('change',controls);
$('refresh').addEventListener('click',()=>run(async()=>{clear();await refresh();}));
$('example').addEventListener('click',()=>{const r=sourceRecords.find(v=>v.id===$('source').value);if(!r)return;clear();$('input').value=JSON.stringify({eventId:'m-'+crypto.randomUUID().slice(0,18),objective:'Reviewed local text analysis',candidates:[{id:'text',goal:'text_profile',refs:[{id:r.id,revision:r.revision}],query:null,cost:1,value:1,required:true,dependsOn:[]}],policy:{budget:1,taskLimit:1,specialistLimits:{quantitative:0,tabular:0,linguistic:1}},conflicts:[],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'},null,2);});
$('preview').addEventListener('click',()=>run(async()=>{clear();const input=JSON.parse($('input').value);display('preview',await post('preview',{input}),input);}));
$('retain').addEventListener('click',()=>{if($('retain').disabled)return;const {record,input}=selection;run(async()=>{const r=await post('retain',{input,reviewHash:record.reviewHash,confirmation:'RETAIN '+record.retentionHash});await refresh();$('history').value=r.eventId;display('record',r);});});
$('inspect').addEventListener('click',()=>run(async()=>{clear();display('record',await post('inspect',{eventId:$('history').value}));}));
for(const [action,verb] of [['execute','APPROVE'],['cancel','CANCEL'],['recover','RECOVER']])$(action).addEventListener('click',()=>{if($(action).disabled)return;const r=selection.record;run(async()=>{const d=await post(action,{eventId:r.eventId,reviewHash:r.reviewHash,confirmation:verb+' '+r.reviewHash});await refresh();display('record',d);});});
for(const action of ['assess','verify'])$(action).addEventListener('click',()=>{if($(action).disabled)return;const r=selection.record;run(async()=>show('result',await post(action,{eventId:r.eventId})));});
try{const r=await fetch('/api/session'),s=await r.json();token=s.token;enabled=s.specialistsEnabled===true;if(enabled){show('catalog',await post('catalog',{}));await refresh();show('specialist-status','Local specialist workspace ready.');}else show('specialist-status','Specialist storage is disabled. Configure a private local database to enable it.');}catch{enabled=false;show('specialist-status','Unable to connect to local workspace.');}controls();
