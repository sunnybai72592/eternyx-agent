import {demoRunFreshness,demoRunOptionLabel} from './presentation.js';
export function mountMissionDemo(request){
 const find=id=>document.getElementById('mission-demo'+(id?'-'+id:''));
 const panel=find(),select=find('jobs'),command=find('command'),prepare=find('prepare'),refresh=find('refresh'),approve=find('approve'),cancel=find('cancel'),status=find('status'),record=find('record'),freshness=find('freshness');
 const api=(action,body)=>request('/api/mission-demo/'+action,body);
 let active=null,busy=false,known=[],latest=null,timer=null;
 const descriptions={
  awaiting_review:'Awaiting review. Compare the manifest and type its exact command.',
  approved:'Approved. Waiting for the separate local worker to claim this job.',
  running:'The local worker is running the sample.',
  completed:'Completed. Inspect the verified receipts below.',
  cancelled:'The pending job was cancelled.',
  expired:'This review expired. Prepare a fresh sample to run it.',
  interrupted:'Execution was interrupted. No automatic retry.',
  failed:'Execution failed. No automatic retry.'
  };
  // A receipt is only current when it belongs to the newest run. An earlier run
  // stays readable, but it is always labelled as earlier so it cannot be read
  // as the result of the latest rehearsal.
  function optionLabel(job){return demoRunOptionLabel(job.id,job.state,latest);}
 function controls(){
  const reviewing=active?.state==='awaiting_review';
  prepare.disabled=refresh.disabled=busy;
  select.disabled=busy||known.length===0;
  command.disabled=busy||!reviewing;
  approve.disabled=busy||!reviewing||command.value!=='APPROVE '+active.reviewHash;
  cancel.disabled=busy||!['awaiting_review','approved'].includes(active?.state);
 }
 function render(job){
  const changed=active?.id!==job?.id||active?.state!==job?.state;
  active=job;
  if(changed)command.value='';
  const entry=known.find(({id})=>id===job?.id);
  if(entry){
   entry.state=job.state;
   const option=[...select.options].find(x=>x.value===job.id);
   if(option)option.textContent=optionLabel(entry);
   select.value=job.id;
  }
  status.textContent=job?(descriptions[job.state]??'Job status unavailable.'):'No sample selected.';
  const freshnessState=demoRunFreshness(job?.id,latest);
  freshness.textContent=freshnessState.text;
  freshness.dataset.state=freshnessState.state;
  record.textContent=job?JSON.stringify(job.state==='awaiting_review'?{...job,approvalCommand:'APPROVE '+job.reviewHash}:job,null,2):'No sample selected.';
 }
 async function reload(preferred){
  const {jobs,latestId}=await api('list',{});
  known=jobs;
  latest=latestId??null;
  select.replaceChildren();
  for(const job of known){
   const option=document.createElement('option');
   option.value=job.id;option.textContent=optionLabel(job);select.append(option);
  }
  const selected=known.find(({id})=>id===preferred)??known[0];
  render(selected?await api('inspect',{id:selected.id}):null);
 }

 function schedule(){
  clearTimeout(timer);
  if(!document.hidden&&['approved','running'].includes(active?.state)){
   timer=setTimeout(()=>perform(async()=>render(await api('inspect',{id:active.id}))),1200);
  }
 }
 async function perform(action){
  if(busy)return;
  busy=true;clearTimeout(timer);controls();
  try{await action();}
  catch(e){status.textContent='Could not update the demo: '+e.message+'.';}
  finally{busy=false;controls();schedule();}
 }
 prepare.addEventListener('click',()=>perform(async()=>reload((await api('prepare',{})).id)));
 refresh.addEventListener('click',()=>perform(()=>reload(active?.id)));
 select.addEventListener('change',()=>perform(async()=>render(await api('inspect',{id:select.value}))));
 command.addEventListener('input',controls);
 approve.addEventListener('click',()=>{
  if(approve.disabled)return;
  const {id,reviewHash}=active,confirmation=command.value;
  command.value='';
  perform(async()=>render(await api('approve',{id,reviewHash,confirmation})));
 });
 cancel.addEventListener('click',()=>{
  const id=active.id;
  perform(async()=>render(await api('cancel',{id})));
 });
 document.addEventListener('visibilitychange',schedule);
 panel.hidden=false;
 return perform(()=>reload());
}
