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

const designer=$('entity-builder');
const element=(tag,attrs={},content='')=>{
 const el=document.createElement(tag);
 for(const [k,v] of Object.entries(attrs)){if(k==='class')el.className=v;else el.setAttribute(k,String(v));}
 if(content)el.textContent=content;return el;
};
let fieldSerial=0;
const input=(parent,label,value,attrs={})=>{
 const ident='designer-field-'+(++fieldSerial),l=element('label',{for:ident},label),el=element('input',{id:ident,...attrs});
 el.value=String(value??'');parent.append(l,el);return el;
};
function outline(){
 const entities=[...designer.querySelectorAll('[data-entity]')];
 const relations=[];
 for(const e of entities){
  for(const f of e.querySelectorAll('[data-field]'))if(f.querySelector('[data-type]').value==='reference')relations.push(e.querySelector('[data-entity-name]').value+'.'+f.querySelector('[data-field-name]').value+' → '+f.querySelector('[data-target]').value);
 }
 show('relationship-summary',relations.length?relations.join(' · '):'No relationships.');
 $('add-entity').disabled=entities.length>=4;
 for(const e of entities)e.querySelector('[data-add-field]').disabled=e.querySelectorAll('[data-field]').length>=8;
}
function addField(container,field={name:'field',type:'text',maxBytes:80}){
 if(container.querySelectorAll('[data-field]').length>=8)return;
 const row=element('fieldset',{'data-field':'',class:'summary-item'});row.append(element('legend',{},'Field'));
 input(row,'Field name',field.name,{'data-field-name':'',required:'',maxlength:32,pattern:'[a-z][a-z0-9_]{0,31}'});
 const typeId='designer-field-'+(++fieldSerial);
 const type=element('select',{id:typeId,'data-type':''});
 for(const v of ['text','integer','boolean','reference'])type.append(element('option',{value:v},v));
 type.value=field.type;row.append(element('label',{for:typeId},'Field type'),type);
 const settings=element('div');row.append(settings);
 function update(){
  settings.replaceChildren();
  if(type.value==='text')input(settings,'Maximum UTF-8 bytes',field.maxBytes??80,{'data-maxbytes':'',type:'number',min:1,max:256,required:''});
  if(type.value==='integer'){
   input(settings,'Minimum',field.min??0,{'data-min':'',type:'number',min:-1000000,max:1000000,required:''});
   input(settings,'Maximum',field.max??100,{'data-max':'',type:'number',min:-1000000,max:1000000,required:''});
  }
  if(type.value==='reference')input(settings,'Earlier entity name',field.target??'',{'data-target':'',required:'',maxlength:32,pattern:'[a-z][a-z0-9_]{0,31}'});
  outline();
 }
 type.addEventListener('change',update);
 const remove=element('button',{type:'button',class:'secondary'},'Remove field');remove.addEventListener('click',()=>{row.remove();outline();});
 row.append(remove);container.append(row);update();
}
function addEntity(entity={name:'entity',fields:[{name:'title',type:'text',maxBytes:80}]}){
 if(designer.querySelectorAll('[data-entity]').length>=4)return;
 const group=element('fieldset',{'data-entity':'',class:'summary-item'});group.append(element('legend',{},'Entity'));
 input(group,'Entity name',entity.name,{'data-entity-name':'',required:'',maxlength:32,pattern:'[a-z][a-z0-9_]{0,31}'});
 const fields=element('div',{'data-fields':''});group.append(fields);
 const add=element('button',{type:'button','data-add-field':'',class:'secondary'},'Add field');
 const remove=element('button',{type:'button',class:'secondary'},'Remove entity');
 add.addEventListener('click',()=>addField(fields));remove.addEventListener('click',()=>{group.remove();outline();});
 group.append(add,remove);designer.append(group);
 for(const f of entity.fields)addField(fields,f);
 outline();
}
function relationalSample(){
 designer.replaceChildren();$('relational-title').value='Project tracker';
 addEntity({name:'projects',fields:[{name:'title',type:'text',maxBytes:80}]});
 addEntity({name:'tasks',fields:[{name:'project',type:'reference',target:'projects'},{name:'progress',type:'integer',min:0,max:100},{name:'active',type:'boolean'}]});
 $('relational-records').value=JSON.stringify([{entity:'projects',id:'p1',values:{title:'Example project'}},{entity:'tasks',id:'t1',values:{project:'p1',progress:20,active:true}}],null,2);
 $('relational-operations').value=JSON.stringify([{operation:'create',entity:'tasks',id:'t2',values:{project:'p1',progress:0,active:true}},{operation:'update',entity:'tasks',id:'t2',values:{project:'p1',progress:100,active:false}},{operation:'delete',entity:'tasks',id:'t1'}],null,2);
 outline();
}
function readSchema(){
 const entities=[...designer.querySelectorAll('[data-entity]')].map(e=>({name:e.querySelector('[data-entity-name]').value,fields:[...e.querySelectorAll('[data-field]')].map(f=>{
  const name=f.querySelector('[data-field-name]').value,type=f.querySelector('[data-type]').value;
  if(type==='text')return {name,type,maxBytes:f.querySelector('[data-maxbytes]').valueAsNumber};
  if(type==='integer')return {name,type,min:f.querySelector('[data-min]').valueAsNumber,max:f.querySelector('[data-max]').valueAsNumber};
  if(type==='reference')return {name,type,target:f.querySelector('[data-target]').value};
  return {name,type};
 })}));
 return {title:$('relational-title').value,entities};
}
$('add-entity').addEventListener('click',()=>addEntity());
$('load-relational').addEventListener('click',relationalSample);
designer.addEventListener('input',outline);
relationalSample();


const projectRecord=()=>record?.manifest?.schema==='eternyx-project-release-review-v1'?record:null;
function projectDraft(p,next=false){
 const draft=next?{projectId:p.projectId,revision:p.targetRevision,objective:'',files:p.after,changes:[],assertions:[]}:{projectId:p.projectId,revision:p.revision,objective:p.objective,files:p.before,changes:p.patchManifest.changes.map(c=>({path:c.path,content:c.after})),assertions:p.assertions};
 $('project-id').value=draft.projectId;$('project-revision').value=draft.revision;$('project-objective').value=draft.objective;
 for(const k of ['files','changes','assertions'])$('project-'+k).value=JSON.stringify(draft[k],null,2);
}
function loadProject(){
 $('project-id').value='sample';$('project-revision').value=1;$('project-objective').value='Update sample count';
 $('project-files').value=JSON.stringify([{path:'src/app.mjs',content:"import { count } from './count.mjs';\nexport const value = count;\n"},{path:'src/count.mjs',content:'export const count = 1;\n'}],null,2);
 $('project-changes').value=JSON.stringify([{path:'src/count.mjs',content:'export const count = 2;\n'}],null,2);
 $('project-assertions').value=JSON.stringify([{id:'new-count',path:'src/count.mjs',kind:'contains',value:'count = 2'}],null,2);
}
function compareProject(){
 const p=projectRecord()?.manifest.plan,path=$('project-compare').value;
 show('project-before',p?.before.find(f=>f.path===path)?.content??'');
 show('project-after',p?.after.find(f=>f.path===path)?.content??'');
}
function renderProject(){
 const r=projectRecord(),p=r?.manifest.plan;
 $('project-analysis').hidden=!p;
 $('project-compare').replaceChildren();
 if(!p){for(const key of ['gate','inventory','impact','regression','before','after','patch'])show('project-'+key,'');return;}
 show('project-gate',r.result?'Release gate: '+r.result.release.releaseGate+' · syntax and declarative checks only.':'Review only · no syntax checks executed.');
 show('project-inventory',{files:p.candidate.entries,dependencyCandidates:p.candidate.references,newUnresolved:p.addedUnresolved});
 show('project-impact',p.impact);
 show('project-regression',p.regression);
 show('project-patch',p.patch.patch);
 for(const file of p.before)$('project-compare').append(element('option',{value:file.path},file.path));
 $('project-compare').value=p.patchManifest.changes[0].path;compareProject();
}
async function refreshProjectHistory(){
 const list=$('project-history'),previous=list.value;
 list.replaceChildren(element('option',{value:''},'Select a review'));
 if(!enabled)return;
 const h=await post('project-history',{});
 for(const row of h.records.filter(x=>['completed','failed','expired','cancelled'].includes(x.state)))list.append(element('option',{value:row.id},row.projectId+' · r'+row.revision+' → '+row.targetRevision+' · '+(row.releaseGate??row.state)));
 if([...list.options].some(o=>o.value===previous))list.value=previous;
}
$('project-compare').addEventListener('change',compareProject);
$('project-history').addEventListener('change',controls);
$('load-project').addEventListener('click',loadProject);loadProject();
$('restore-project').addEventListener('click',()=>{
 const r=projectRecord();if(!r||$('restore-project').disabled)return;
 projectDraft(r.manifest.plan);show('project-history-note','Reviewed draft restored. A new review is required.');
});
$('advance-project').addEventListener('click',()=>{
 const r=projectRecord();if(!r||$('advance-project').disabled||r.result?.release.releaseGate!=='passed')return;
 projectDraft(r.manifest.plan,true);show('project-history-note','Passing candidate loaded as the next draft. Add new changes and assertions before review.');
});
$('select-project').addEventListener('click',()=>action(async()=>{
 select(await post('select-project',{id:$('project-history').value}));
 show('app-status','Prior project review inspected.');
}));
$('project-form').addEventListener('submit',e=>{
 e.preventDefault();action(async()=>{
  const request={eventId:crypto.randomUUID(),projectId:$('project-id').value,revision:$('project-revision').valueAsNumber,objective:$('project-objective').value,files:JSON.parse($('project-files').value),changes:JSON.parse($('project-changes').value),assertions:JSON.parse($('project-assertions').value)};
  select(await post('prepare-project',request));show('app-status','Project review prepared. No execution yet.');
 });
});


let registryEnabled=false,registryHeads=[],registryPublication=null,registryRestore=null,registryInspected=null;
function clearRegistryPublication(){registryPublication=null;show('registry-publication','No publication prepared.');$('registry-publish-confirm').value='';}
function clearRegistryRestore(){registryRestore=null;show('registry-restore-view','No restoration candidate verified.');$('registry-restore-confirm').value='';}
function clearRegistryHistory(){
 for(const id of ['registry-from','registry-to'])$(id).replaceChildren();
 show('registry-history-view','Select a project and inspect history.');show('registry-detail','No release inspected.');
 registryInspected=null;$('registry-checkpoint-confirm').value='';
}
function registryControlState(canEdit){
 $('registry-controls').disabled=!registryEnabled||!canEdit;
 const head=registryHeads.find(h=>h.projectId===$('registry-project').value);
 const passing=projectRecord()?.state==='completed'&&projectRecord()?.result?.release.releaseGate==='passed';
 $('registry-preview').disabled=!passing;
 $('registry-publish').disabled=!registryPublication||!passing||registryPublication.reviewHash!==record?.reviewHash||$('registry-publish-confirm').value!=='PUBLISH '+registryPublication.packageHash;
 $('registry-history-button').disabled=!head;
 $('registry-inspect').disabled=!head||!$('registry-to').value;
 $('registry-compare').disabled=!head||!$('registry-from').value||!$('registry-to').value;
 $('registry-draft').disabled=!registryInspected;
 $('registry-checkpoint').disabled=!head||$('registry-checkpoint-confirm').value!=='CHECKPOINT '+head.packageHash;
 $('registry-restore-preview').disabled=!$('registry-restore-file').files.length;
 $('registry-restore').disabled=!registryRestore||$('registry-restore-confirm').value!=='RESTORE '+registryRestore.report.checkpointHash;
}
async function refreshRegistry(){
 clearRegistryPublication();clearRegistryRestore();clearRegistryHistory();
 const choice=$('registry-project'),previous=choice.value;choice.replaceChildren(element('option',{value:''},'Select a project'));
 registryEnabled=false;registryHeads=[];
 if(!enabled){show('registry-status','Registry locked.');return;}
 const result=await post('registry-list',{});registryEnabled=result.enabled;registryHeads=result.projects;
 for(const h of registryHeads)choice.append(element('option',{value:h.projectId},h.projectId+' · r'+h.revision));
 if(registryHeads.some(h=>h.projectId===previous))choice.value=previous;
 show('registry-status',registryEnabled?'Registry ready · '+registryHeads.length+' persistent projects.':'Registry locked. Enable private registry storage in the local CLI configuration.');
}
function downloadRegistry(value,name){
 const url=URL.createObjectURL(new Blob([JSON.stringify(value)+'\n'],{type:'application/json'}));
 try{const a=document.createElement('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();}
 finally{setTimeout(()=>URL.revokeObjectURL(url),1000);}
}
$('registry-project').addEventListener('change',()=>{clearRegistryHistory();controls();});
for(const id of ['registry-from','registry-to','registry-publish-confirm','registry-checkpoint-confirm','registry-restore-confirm'])$(id).addEventListener('input',controls);
$('registry-history-button').addEventListener('click',()=>action(async()=>{
 const projectId=$('registry-project').value,h=await post('registry-history',{projectId});
 clearRegistryHistory();show('registry-history-view',h.records);
 for(const id of ['registry-from','registry-to'])for(const row of h.records)$(id).append(element('option',{value:row.revision},'Revision '+row.revision));
 $('registry-to').value=String(h.records.at(-1).revision);
}));
$('registry-inspect').addEventListener('click',()=>action(async()=>{
 const projectId=$('registry-project').value,revision=Number($('registry-to').value);
 const pkg=await post('registry-inspect',{projectId,revision});
 registryInspected=pkg;show('registry-detail',pkg);
}));
$('registry-compare').addEventListener('click',()=>action(async()=>{
 registryInspected=null;show('registry-detail',await post('registry-compare',{projectId:$('registry-project').value,from:Number($('registry-from').value),to:Number($('registry-to').value)}));
}));
$('registry-draft').addEventListener('click',()=>{
 if(!registryInspected||$('registry-draft').disabled||$('registry-controls').disabled)return;
 projectDraft(registryInspected.manifest.plan,true);show('registry-status','Inspected candidate loaded as draft; a new review is required.');
});
$('registry-preview').addEventListener('click',()=>action(async()=>{
 const r=projectRecord();clearRegistryPublication();
 registryPublication=await post('registry-publish-preview',{id:r.id,reviewHash:r.reviewHash});
 show('registry-publication',registryPublication);
}));
$('registry-publish').addEventListener('click',()=>{
 if($('registry-publish').disabled||$('registry-controls').disabled)return;
 const p=registryPublication,r=projectRecord(),confirmation=$('registry-publish-confirm').value;
 action(async()=>{
  const result=await post('registry-publish',{id:r.id,reviewHash:r.reviewHash,packageHash:p.packageHash,expectedHead:p.expectedHead,confirmation});
  await refreshRegistry();$('registry-project').value=result.projectId;
  show('registry-status','Published locally · revision '+result.revision+' · '+result.packageHash);
 });
});
$('registry-checkpoint').addEventListener('click',()=>action(async()=>{
 const head=registryHeads.find(h=>h.projectId===$('registry-project').value);
 const checkpoint=await post('registry-checkpoint',{projectId:head.projectId,expectedHead:head.packageHash,confirmation:$('registry-checkpoint-confirm').value});
 downloadRegistry(checkpoint,'eternyx-checkpoint-'+checkpoint.checkpointHash.slice(0,12)+'.json');
 $('registry-checkpoint-confirm').value='';show('registry-status','Verified checkpoint prepared.');
}));
$('registry-restore-file').addEventListener('change',()=>{clearRegistryRestore();controls();});
$('registry-restore-preview').addEventListener('click',()=>action(async()=>{
 clearRegistryRestore();const file=$('registry-restore-file').files[0];
 if(!file||file.size>65536)throw Error('Use CLI for larger checkpoints');
 const checkpoint=JSON.parse(await file.text()),report=await post('registry-restore-preview',{checkpoint});
 registryRestore={checkpoint,report};show('registry-restore-view',report);
}));
$('registry-restore').addEventListener('click',()=>{
 if($('registry-restore').disabled||$('registry-controls').disabled)return;
 const candidate=registryRestore,confirmation=$('registry-restore-confirm').value;
 action(async()=>{
  const result=await post('registry-restore',{checkpoint:candidate.checkpoint,confirmation});
  $('registry-restore-file').value='';await refreshRegistry();
  $('registry-project').value=result.projectId;show('registry-status','Restored absent project · '+result.releases+' releases.');
 });
});


let pipelineEnabled=false,pipelineRecord=null,pipelinePending=false,pipelineDurable=false;
const pipelineTerminal=new Set(['completed','blocked','failed','cancelled','expired']);
const pipelineActive=()=>pipelinePending||!!pipelineRecord&&!pipelineTerminal.has(pipelineRecord.state);
const pipelineVerb={awaiting_recovery:'RECOVER',awaiting_plan:'START',awaiting_inference:'INFER',awaiting_validation:'VALIDATE',awaiting_final:'FINALIZE'};
function pipelineExample(){
 $('pipeline-request').value=JSON.stringify({projectId:'pipeline-sample',revision:1,objective:'Update count',files:[{path:'src/count.mjs',content:'export const count = 1;\n'}],stages:[{id:'count',objective:'Update count to 2',paths:['src/count.mjs'],dependsOn:[],assertions:[{id:'new-count',path:'src/count.mjs',kind:'contains',value:'count = 2'}]}]},null,2);
}
function renderPipeline(r){
 const changed=pipelineRecord?.id!==r?.id||pipelineRecord?.review?.reviewHash!==r?.review?.reviewHash||pipelineRecord?.result?.resultHash!==r?.result?.resultHash;
 pipelineRecord=r;
 if(changed){$('pipeline-confirm').value='';$('pipeline-export-confirm').value='';}
 const verb=pipelineVerb[r?.state];
 show('pipeline-progress',r?'State: '+r.state+' · stages passed '+r.stageIndex+'/'+r.plan.stages.length+' · attempt '+r.attempt:'No mission selected.');
 show('pipeline-plan',r?.plan??'No plan.');
 show('pipeline-review',r?.review?{confirmation:verb+' '+r.review.reviewHash,review:r.review}: 'No pending review.');
 show('pipeline-evidence',r?.history??[]);
 show('pipeline-result',r?.result?{confirmation:'EXPORT '+r.result.resultHash,receipt:r.result}:r?.error??'No final receipt.');
 $('pipeline-step').textContent=verb?'Authorize '+verb:'No pending step';
 controls();
}
async function refreshPipeline(){
 const s=await post('pipeline-status',{});pipelineEnabled=s.enabled;pipelinePending=s.pending;pipelineDurable=s.durable;
 const h=$('pipeline-history'),previous=h.value;h.replaceChildren(element('option',{value:''},'Select mission'));
 for(const row of s.history.filter(x=>pipelineTerminal.has(x.state)||x.state==='awaiting_recovery'))h.append(element('option',{value:row.id},row.projectId+' · '+row.state));
 if([...h.options].some(o=>o.value===previous))h.value=previous;
 renderPipeline(s.record);
 show('pipeline-journal-view',pipelineDurable&&s.record? (await post('pipeline-journal',{id:s.record.id})).entries:'No durable journal selected.');
 show('pipeline-status',pipelineEnabled?(pipelineDurable?'Durable local pipeline enabled. Restart requires fresh recovery approval.':'Local model pipeline enabled. No automatic inference.'):'Pipeline locked. Enable explicit local model and pipeline configuration.');
}
function pipelineControls(normalPending){
 const editable=enabled&&pipelineEnabled&&!busy&&!uncertain&&!normalPending&&!pipelineActive();
 $('pipeline-draft-controls').disabled=!editable;
 $('pipeline-select').disabled=!$('pipeline-history').value;
 $('pipeline-recover').disabled=!pipelineRecord||!pipelineTerminal.has(pipelineRecord.state);
 const verb=pipelineVerb[pipelineRecord?.state],ready=enabled&&pipelineEnabled&&!busy&&!uncertain&&!normalPending&&!pipelinePending&&!!verb;
 $('pipeline-confirm').disabled=!ready;
 $('pipeline-step').disabled=!ready||$('pipeline-confirm').value!==verb+' '+pipelineRecord.review.reviewHash;
 $('pipeline-cancel').disabled=!pipelineEnabled||busy||uncertain||!pipelineRecord||pipelineTerminal.has(pipelineRecord.state);
 const done=enabled&&pipelineEnabled&&!busy&&!uncertain&&!normalPending&&!pipelinePending&&pipelineRecord?.state==='completed';
 $('pipeline-export-confirm').disabled=!done;
 for(const id of ['pipeline-export','pipeline-export-evidence'])$(id).disabled=!done||$('pipeline-export-confirm').value!=='EXPORT '+pipelineRecord.result.resultHash;
}
$('pipeline-example').addEventListener('click',pipelineExample);pipelineExample();
for(const id of ['pipeline-history','pipeline-confirm','pipeline-export-confirm'])$(id).addEventListener('input',controls);
$('pipeline-prepare').addEventListener('click',()=>action(async()=>{
 const draft=JSON.parse($('pipeline-request').value);
 renderPipeline(await post('pipeline-prepare',{...draft,eventId:crypto.randomUUID()}));
 show('app-status','Engineering mission prepared. No model inference yet.');
}));
$('pipeline-select').addEventListener('click',()=>action(async()=>{
 renderPipeline(await post('pipeline-select',{id:$('pipeline-history').value}));
 show('app-status','Prior engineering mission inspected.');
}));
$('pipeline-recover').addEventListener('click',()=>{
 if($('pipeline-draft-controls').disabled||!pipelineRecord)return;
 const p=pipelineRecord.plan;
 $('pipeline-request').value=JSON.stringify({projectId:p.projectId,revision:p.revision,objective:p.objective,files:p.baseline,stages:p.stages},null,2);
 show('pipeline-status','Original draft restored. New mission and approvals required.');
});
$('pipeline-step').addEventListener('click',()=>{
 if($('pipeline-step').disabled)return;
 const r=pipelineRecord,verb=pipelineVerb[r.state],confirmation=$('pipeline-confirm').value;
 const path={RECOVER:'recover',START:'start',INFER:'infer',VALIDATE:'validate',FINALIZE:'finalize'}[verb];
 action(async()=>{
  show('pipeline-status','Running approved '+verb+' step.');
  renderPipeline(await post('pipeline-'+path,{id:r.id,reviewHash:r.review.reviewHash,confirmation}));
  show('app-status','Engineering mission: '+pipelineRecord.state+'.');
 });
});
$('pipeline-cancel').addEventListener('click',()=>action(async()=>{
 renderPipeline(await post('pipeline-cancel',{id:pipelineRecord.id}));show('app-status','Engineering mission cancelled.');
}));
for(const id of ['pipeline-export','pipeline-export-evidence'])$(id).addEventListener('click',()=>{
 if($(id).disabled)return;
 const r=pipelineRecord,confirmation=$('pipeline-export-confirm').value;
 action(async()=>{
  const output=await post('pipeline-export',{id:r.id,resultHash:r.result.resultHash,confirmation});
  if(output.receipt?.resultHash!==r.result.resultHash||output.package?.packageHash!==r.result.packageHash)throw Error('Pipeline export mismatch');
  downloadRegistry(id==='pipeline-export'?output.package:output,'eternyx-pipeline-'+r.result.resultHash.slice(0,12)+(id==='pipeline-export'?'-release':'-evidence')+'.json');
  $('pipeline-export-confirm').value='';show('app-status','Verified engineering mission export prepared.');
 });
});

function controls(){
 const pending=['awaiting_review','running','cancelling'].includes(record?.state);
 const canEdit=enabled&&!busy&&!uncertain&&!pending&&!pipelineActive();
 pipelineControls(pending);
 for(const id of ['app-template','app-title','app-spec','app-operations','prepare-app','load-sample'])$(id).disabled=!canEdit;
 $('designer-controls').disabled=!canEdit;
 $('upgrade-controls').disabled=!canEdit;
 $('project-controls').disabled=!canEdit;
 registryControlState(canEdit);
 $('project-history').disabled=!canEdit;
 $('select-project').disabled=!canEdit||!$('project-history').value;
 $('restore-project').disabled=!canEdit||!projectRecord();
 $('advance-project').disabled=!canEdit||projectRecord()?.result?.release.releaseGate!=='passed';
 const ready=enabled&&!busy&&!uncertain&&!pipelineActive()&&record?.state==='awaiting_review';
 $('confirm-app').disabled=!ready;
 $('execute-app').disabled=!ready||!$('confirm-app').checked;
 $('cancel-app').disabled=!enabled||busy||uncertain||!['awaiting_review','running','cancelling'].includes(record?.state);
 $('refresh-app').disabled=!token||busy;
 $('export-app').disabled=!enabled||busy||uncertain||pipelineActive()||record?.state!=='completed'||(!!projectRecord()&&record.result?.release.releaseGate!=='passed');
}
function select(r){
 if(record?.id!==r?.id||record?.reviewHash!==r?.reviewHash)clearRegistryPublication();
 record=r;$('confirm-app').checked=false;show('app-review',r??'No review.');
 const result=r?.state==='completed'?r.result:null;
 show('app-receipt',result??'No receipt.');
 const list=$('check-list');list.replaceChildren();
 const project=!!projectRecord(),checks=project?(result?.evidence?.checks??[]):(result?.checks??[]);
 show('evidence-summary',result?(project?'Release gate: '+result.release.releaseGate+' · '+checks.length+' syntax/JSON observations. Project code not executed.':checks.length+' verified observations · disposable application removed.'):'No verified result selected.');
 for(const check of checks){
  const node=document.createElement('div');node.className='summary-item';
  node.textContent=project?check.path+' · '+check.kind+' · before '+(check.before?'pass':'fail')+' → after '+(check.after?'pass':'fail'):check.name+' · '+check.status;list.append(node);
 }
 renderProject();controls();
}
async function post(path,body){
 const encoded=JSON.stringify(body);
 if(new TextEncoder().encode(encoded).length>65536)throw Error('Request exceeds 64 KiB');
 const response=await fetch('/api/engineering/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Token':token},body:encoded});
 const v=await response.json();if(!response.ok)throw Error(v.error||'REQUEST_FAILED');return v;
}
async function refresh(){
 const s=await post('status',{});enabled=s.enabled;capacity=s.capacity;uncertain=false;select(s.record);await refreshRegistry();await refreshPipeline();
 show('availability',enabled?'Enabled · synthetic local fixtures only.':'Locked. Set ETERNYX_ENGINEERING_REHEARSAL=1 before launching the local runtime.');
 show('app-status',enabled?'Engineering workspace ready.':'Application engineering disabled.');
}
async function action(fn){
 if(busy||!token)return;busy=true;controls();
 try{await fn();if(enabled)await refreshProjectHistory();await refreshPipeline();}
 catch(e){uncertain=true;$('pipeline-confirm').value='';$('pipeline-export-confirm').value='';show('pipeline-status','State uncertain. Refresh before approving another step.');clearRegistryPublication();clearRegistryRestore();clearRegistryHistory();show('registry-status','Refresh state before further registry operations.');$('confirm-app').checked=false;show('app-receipt','State uncertain. Refresh before taking any further action.');$('check-list').replaceChildren();show('evidence-summary','No verified result selected.');show('app-status',e.message+' — refresh state.');}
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
$('relational-form').addEventListener('submit',e=>{
 e.preventDefault();action(async()=>{
  const schema=readSchema(),records=JSON.parse($('relational-records').value),operations=JSON.parse($('relational-operations').value);
  select(await post('prepare-relational',{eventId:crypto.randomUUID(),schema,records,operations}));
  show('app-status','Relational review prepared. No execution yet.');
 });
});

function loadUpgrade(){
 const schema={title:'Projects',entities:[{name:'projects',fields:[{name:'title',type:'text',maxBytes:80}]}]};
 const second=structuredClone(schema);second.entities[0].fields.push({name:'active',type:'boolean'});
 const third=structuredClone(second);third.entities[0].fields[0].maxBytes=120;
 $('upgrade-spec').value=JSON.stringify({applicationId:'project-tracker',baseVersion:1,before:{schema,records:[{entity:'projects',id:'p1',values:{title:'Example project'}}]},steps:[{fromVersion:1,toVersion:2,afterSchema:second,defaults:[{entity:'projects',field:'active',value:true}]},{fromVersion:2,toVersion:3,afterSchema:third,defaults:[]}]},null,2);
}
$('load-upgrade').addEventListener('click',loadUpgrade);loadUpgrade();
$('upgrade-form').addEventListener('submit',e=>{
 e.preventDefault();action(async()=>{
  const spec=JSON.parse($('upgrade-spec').value);
  select(await post('prepare-upgrade',{...spec,eventId:crypto.randomUUID()}));
  show('app-status','Upgrade review prepared. No execution yet.');
 });
});

$('execute-app').addEventListener('click',()=>{
 if(!$('confirm-app').checked||record?.state!=='awaiting_review')return;
 action(async()=>{const r=record;show('app-status','Running local application acceptance.');select(await post('execute',{id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash}));show('app-status','Application acceptance: '+record.state+'.');});
});
$('cancel-app').addEventListener('click',()=>action(async()=>{select(await post('cancel',{id:record.id}));show('app-status','Application review: '+record.state+'.');}));
$('refresh-app').addEventListener('click',()=>action(refresh));
$('export-app').addEventListener('click',()=>action(async()=>{
 const r=record;if(r?.state!=='completed'||$('export-app').disabled&&projectRecord()&&r.result?.release.releaseGate!=='passed')return;
 const pkg=await post('export',{id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash});
 if(pkg.reviewHash!==r.reviewHash||pkg.receipt?.resultHash!==r.result.resultHash||!/^[a-f0-9]{64}$/.test(pkg.packageHash))throw Error('Package review mismatch');
 const url=URL.createObjectURL(new Blob([JSON.stringify(pkg)+'\n'],{type:'application/json'}));
 try{const a=document.createElement('a');a.href=url;a.download=(projectRecord()?'eternyx-project-':'eternyx-app-')+pkg.packageHash.slice(0,12)+'.json';document.body.append(a);a.click();a.remove();}
 finally{setTimeout(()=>URL.revokeObjectURL(url),1000);}
 show('app-status','Verified application package prepared: '+pkg.packageHash.slice(0,12)+'.');
}));
try{const response=await fetch('/api/session');if(!response.ok)throw Error();const s=await response.json();if(s.accountPreview||typeof s.token!=='string')throw Error();token=s.token;await refresh();if(enabled)await refreshProjectHistory();}
catch{token=null;show('availability','Workspace unavailable.');show('app-status','Local runtime unavailable.');}
controls();
