const $=id=>document.getElementById(id);
function updateMobileNavigation(){
 const current=['#chat','#quick-launch'].includes(location.hash)?location.hash:'#home';
 for(const link of $('mobile-nav').querySelectorAll('a')){
  if(link.hash===current)link.setAttribute('aria-current','location');else link.removeAttribute('aria-current');
 }
}
window.addEventListener('hashchange',updateMobileNavigation);
updateMobileNavigation();
$('launcher-customize').addEventListener('click',()=>{
 $('personalization').parentElement.open=true;
 $('theme').focus();
});
let token=null,pending=null,busy=false,planningEnabled=false,memoryEnabled=false,memoryBusy=false,retaining=false,history=[],selectedMemory=new Map(),chatEnabled=false,chatTurns=[];
import {normalizeHistory,appendHistory} from './history.js';
function persistHistory(){
 try{if(retaining)localStorage.setItem('eternyx-conversation',JSON.stringify(history));else localStorage.removeItem('eternyx-conversation');}
 catch{show('history-status','Browser storage unavailable; conversation may not be saved or removed.');}
}
function drawMessage(role,value){const p=document.createElement('p');p.className='message '+role;p.textContent=value;const log=$('conversation-log');log.append(p);while(log.children.length>20)log.firstElementChild.remove();log.scrollTop=log.scrollHeight;}
import {resolveAppearance,validTheme,validAccent,taskSummary,receiptSummary,reportsAllVerified,receiptFreshness} from './presentation.js';
function renderItems(id,items){const target=$(id);target.replaceChildren();for(const item of items){const node=document.createElement('div');node.className='summary-item'+(item.verified?' verified':'');const heading=document.createElement('strong');heading.textContent=item.title;const detail=document.createElement('p');detail.textContent=item.detail;node.append(heading,detail);target.append(node);}}
function missionProgress(step,detail){
 Array.from($('mission-steps').children).forEach((node,index)=>{
  if(index===step)node.setAttribute('aria-current','step');else node.removeAttribute('aria-current');
 });
 show('mission-progress-status',detail);
}
function presentReview(value){pending=value;$('preview').parentElement.open=true;show('preview',value.mission);renderItems('review-summary',value.mission.tasks.map(taskSummary));show('review-state','Awaiting approval');missionProgress(1,value.mission.tasks.length+' task(s) awaiting authorization. Inspect the exact inputs before approving.');}
function resetResults(){show('output','Results will appear here.');renderItems('receipt-summary',[]);receiptKey=null;renderReceiptFreshness();}
// Receipts stay on screen after they are produced. They belong to the mission
// that was approved, so changed inputs must mark them as belonging to an
// earlier mission instead of letting them read as the current result.
let receiptKey=null;
function missionKey(mission){return JSON.stringify({objective:mission?.objective??null,tasks:mission?.tasks?.map(({id,tool,input})=>({id,tool,input}))??[]});}
function currentMissionKey(){try{return missionKey(build());}catch{return 'unreadable-inputs';}}
function renderReceiptFreshness(){const state=receiptFreshness(receiptKey,currentMissionKey());show('receipt-freshness',state.text);$('receipt-freshness').dataset.state=state.state;}
function message(role,value){history=appendHistory(history,role,value);drawMessage(role,value);if(retaining)persistHistory();}
const show=(id,v)=>$(id).textContent=typeof v==='string'?v:JSON.stringify(v,null,2);
const refresh=()=>{
 $('review-button').disabled=!token||busy;
 $('chat-send').disabled=!token||busy||memoryBusy||!chatEnabled;
 $('chat-message').disabled=!token||busy||!chatEnabled;
 $('chat-history').disabled=busy||!chatEnabled||chatTurns.length===0;
 $('chat-clear').disabled=busy;
 $('plan-button').disabled=!token||busy||memoryBusy||!planningEnabled||(selectedMemory.size>0&&!$('context-consent').checked);
 $('context-consent').disabled=busy||memoryBusy||!planningEnabled||selectedMemory.size===0;
 $('prompt').disabled=busy||!planningEnabled;
 $('clear-chat').disabled=busy;
 $('retain-chat').disabled=busy;
 for(const id of ['memory-kind','memory-title','memory-body','memory-save','memory-load','memory-query','memory-search','memory-rank'])$(id).disabled=!token||!memoryEnabled||memoryBusy||busy;
 for(const button of $('memory-list').querySelectorAll('button'))button.disabled=memoryBusy||busy;
 for(const check of $('memory-list').querySelectorAll('input[type=checkbox]'))check.disabled=memoryBusy||busy||!planningEnabled||(!check.checked&&selectedMemory.size>=3);
 $('confirmation').disabled=!pending||busy;
 $('execute').disabled=!pending||busy||!$('confirmation').checked;
 $('cancel').disabled=!pending||busy;
 for(const id of ['objective','tool','payload'])$(id).disabled=busy;
};
const status=v=>show('status',v);
function syncSelection(){show('selected-memory',selectedMemory.size?selectedMemory.size+' selected: '+[...selectedMemory.values()].map(r=>r.title).join(', '):'No saved notes selected.');$('context-consent').checked=false;refresh();}
function clearSelection(){selectedMemory.clear();for(const check of $('memory-list').querySelectorAll('input[type=checkbox]'))check.checked=false;syncSelection();}
$('context-consent').addEventListener('change',refresh);
async function request(path,body){
 const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Token':token},body:JSON.stringify(body)});
 const result=await r.json();if(!r.ok)throw Error(result.error||'REQUEST_FAILED');return result;
}
function drawChat(role,value){const p=document.createElement('p');p.className='message '+role;p.textContent=value;const log=$('general-chat-log');log.append(p);while(log.children.length>20)log.firstElementChild.remove();log.scrollTop=log.scrollHeight;}
$('general-chat').addEventListener('submit',async e=>{
 e.preventDefault();if(!token||busy||memoryBusy||!chatEnabled)return;
 const message=$('chat-message').value.trim();if(!message)return;
 if(new TextEncoder().encode(message).length>2000){show('chat-status','Message exceeds the 2000-byte limit.');return;}
 const history=chatTurns.slice(-4);
 const include=$('chat-history').checked&&history.length>0;
 if(include&&new TextEncoder().encode(JSON.stringify(history)).length>4096){show('chat-status','Previous exchanges exceed 4 KiB. Uncheck history or clear chat.');return;}
 const body=include?{message,history,consent:'USE_RECENT_CHAT_ONCE'}:{message};
 busy=true;$('chat-history').checked=false;refresh();drawChat('user',message);$('chat-message').value='';show('chat-status','Generating local response. No action authorized.');
 try{
  const r=await request('/api/chat',body);
  if(r.state!=='answered'||r.executed!==false||typeof r.reply!=='string')throw Error('INVALID_CHAT_RESPONSE');
  drawChat('assistant',r.reply);
  chatTurns=[...chatTurns,{role:'user',text:message},{role:'assistant',text:r.reply}].slice(-4);
  show('chat-status','Model-generated reply. No tool executed.');
 }catch{show('chat-status','Unable to generate a response. No action executed.');}
 finally{busy=false;refresh();}
});
$('chat-clear').addEventListener('click',()=>{if(!busy){chatTurns=[];$('general-chat-log').replaceChildren();$('chat-history').checked=false;show('chat-status','Temporary conversation cleared.');refresh();}});
function clearReview(){pending=null;$('confirmation').checked=false;show('preview','No mission awaiting review.');renderItems('review-summary',[]);show('review-state','No review');refresh();}
function build(){
 const objective=$('objective').value.trim(),tool=$('tool').value,payload=$('payload').value;
 let input;
 if(tool==='math.sum'||tool==='math.summary'){
  const parts=payload.split(',').map(x=>x.trim());
  if(parts.length>1000||parts.some(x=>!/^[-+]?\d+$/.test(x)||!Number.isSafeInteger(Number(x))||Math.abs(Number(x))>1e9))throw Error('Enter up to 1,000 comma-separated integers, each within ±1 billion.');
  input={values:parts.map(Number)};
 }else if(tool==='text.stats')input={text:payload};
 else if(tool==='text.find'||tool==='data.columnTotals'){try{input=JSON.parse(payload);}catch{throw Error('Enter a valid JSON object with the required fields.');}}
 else throw Error('Unknown tool.');
 return {objective,tasks:[{id:'task-1',tool,input}]};
}
$('ask').addEventListener('submit',async e=>{
 e.preventDefault();if(!token||busy||memoryBusy||!planningEnabled||(selectedMemory.size&&!$('context-consent').checked))return;
 const objective=$('prompt').value.trim();if(!objective)return;
 busy=true;clearReview();refresh();resetResults();
 missionProgress(0,'Preparing a local model proposal. No execution authorized.');
 message('user',objective);$('prompt').value='';status('Requesting a local model proposal. No execution authorized.');
 try{
  const body=selectedMemory.size?{objective,memoryRefs:[...selectedMemory.values()].map(({id,revision})=>({id,revision})),consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'}:{objective};
  clearSelection();
  const r=await request('/api/plan',body);
  if(r.state==='unsupported'){message('assistant',r.reason);status('No supported plan. No task executed.');missionProgress(0,'No supported plan. Try another objective or prepare a manual mission.');}
  else if(r.state==='awaiting_review'){presentReview(r);message('assistant','Proposed '+r.mission.tasks.length+' task(s). Review every input in the authorization section before executing.');status('AI proposal awaiting explicit approval.');}
  else throw Error('INVALID_PLAN_RESPONSE');
 }catch(e){message('assistant','Unable to prepare a mission: '+e.message);status('Planning failed. No task executed.');missionProgress(0,'Unable to prepare a plan. No execution was requested.');}
 finally{busy=false;refresh();}
});
$('clear-chat').addEventListener('click',()=>{if(!busy){history=[];$('conversation-log').replaceChildren();persistHistory();}});
try{
 retaining=localStorage.getItem('eternyx-retain-chat')==='yes';
 if(retaining){history=normalizeHistory(JSON.parse(localStorage.getItem('eternyx-conversation')||'[]'));if(history.length){$('conversation-log').replaceChildren();for(const m of history)drawMessage(m.role,m.text);}}
}catch{history=[];}
$('retain-chat').checked=retaining;
function retentionLabel(){show('history-status',retaining?'Saving up to 20 messages locally in plaintext. No history sent to the model.':'Conversation is temporary. Saved browser history is removed when disabled.');}
retentionLabel();
$('retain-chat').addEventListener('change',()=>{retaining=$('retain-chat').checked;retentionLabel();try{if(retaining)localStorage.setItem('eternyx-retain-chat','yes');else localStorage.removeItem('eternyx-retain-chat');}catch{show('history-status','Browser storage unavailable.');}persistHistory();});
async function loadMemory(query=null,mode='literal'){
 clearSelection();
 const r=await (mode==='related'?request('/api/memory/related',query):mode==='rank'?request('/api/memory/rank',{query}):query===null?request('/api/memory/list',{}):request('/api/memory/search',{query}));
 const rows=r.matches??r.records.map(record=>({record}));const list=$('memory-list');list.replaceChildren();
 for(const {record,matchedTerms} of rows){
  const item=document.createElement('div');item.className='summary-item';
  const title=document.createElement('strong');title.textContent=record.title+' · '+record.kind;
  const body=document.createElement('p');body.textContent=record.body;
  const remove=document.createElement('button');remove.type='button';remove.className='secondary';remove.textContent='Delete note';remove.disabled=memoryBusy;
  remove.addEventListener('click',()=>{if(!memoryBusy&&confirm('Delete this saved memory?'))memoryAction(async()=>{await request('/api/memory/remove',{id:record.id,revision:record.revision});await loadMemory();});});
  const selectLabel=document.createElement('label');selectLabel.className='check';
  const select=document.createElement('input');select.type='checkbox';select.disabled=memoryBusy||busy||!planningEnabled;
  select.addEventListener('change',()=>{if(select.checked&&selectedMemory.size<3)selectedMemory.set(record.id,record);else{selectedMemory.delete(record.id);select.checked=false;}syncSelection();});
  selectLabel.append(select,document.createTextNode('Use this note in next plan'));
  const related=document.createElement('button');related.type='button';related.className='secondary';related.textContent='Find related notes';related.addEventListener('click',()=>memoryAction(()=>loadMemory({id:record.id,revision:record.revision},'related')));
  item.append(title,body);
  if(matchedTerms){const evidence=document.createElement('p');evidence.textContent='Matching terms: '+matchedTerms.join(', ');item.append(evidence);}
  item.append(selectLabel,related,remove);list.append(item);
 }
 show('memory-status',rows.length+(mode==='rank'?' ranked match(es).':mode==='related'?' related note(s).':' saved note(s).'));
}
async function memoryAction(fn){if(!memoryEnabled||!token||memoryBusy||busy)return;memoryBusy=true;refresh();try{await fn();}catch(e){show('memory-status',e.message);}finally{memoryBusy=false;refresh();}}
$('memory-load').addEventListener('click',()=>memoryAction(()=>loadMemory()));
$('memory-search').addEventListener('click',()=>{const q=$('memory-query').value.trim();if(q)memoryAction(()=>loadMemory(q));});
$('memory-rank').addEventListener('click',()=>{const q=$('memory-query').value.trim();if(q)memoryAction(()=>loadMemory(q,'rank'));});
$('memory-form').addEventListener('submit',e=>{e.preventDefault();memoryAction(async()=>{await request('/api/memory/save',{kind:$('memory-kind').value,title:$('memory-title').value,body:$('memory-body').value});$('memory-title').value='';$('memory-body').value='';await loadMemory();});});
$('compose').addEventListener('submit',async e=>{
 e.preventDefault();if(busy||!token)return;busy=true;clearReview();refresh();resetResults();
 missionProgress(0,'Preparing the manual mission for review.');
 try{presentReview(await request('/api/review',build()));status('Review ready. Explicit approval required.');}
 catch(e){status(e.message);missionProgress(0,'Review could not be confirmed. Prepare the mission again.');}finally{busy=false;refresh();}
});
$('confirmation').addEventListener('change',refresh);
$('execute').addEventListener('click',async()=>{
 if(!pending||busy||!$('confirmation').checked)return;
 const review=pending;busy=true;refresh();
 missionProgress(2,'Execution requested. Waiting for the local runtime to return receipts.');
 try{
   const r=await request('/api/execute',{reviewId:review.reviewId,reviewHash:review.reviewHash,confirmation:'APPROVE '+review.reviewHash});
   show('output',r.result??r);
   if(Array.isArray(r.result?.receipts))renderItems('receipt-summary',r.result.receipts.map(receiptSummary));
   receiptKey=missionKey(review.mission);
   renderReceiptFreshness();
  const verified=reportsAllVerified(review.mission,r);
  const detail=verified?r.result.receipts.length+' of '+review.mission.tasks.length+' task receipts reported verified by the local runtime.':'The response did not confirm verified receipts for every reviewed task. Inspect the exact record.';
  status(detail);missionProgress(3,detail);
 }catch(e){status(e.message);missionProgress(-1,'Execution not confirmed. No verified result was received.');}
 finally{busy=false;clearReview();}
});
$('cancel').addEventListener('click',async()=>{
 if(!pending||busy)return;busy=true;refresh();
 missionProgress(1,'Cancellation requested. Waiting for the local runtime to confirm.');
 try{
  const r=await request('/api/cancel',{reviewId:pending.reviewId,reviewHash:pending.reviewHash});
  if(r.state!=='cancelled')throw Error('CANCELLATION_NOT_CONFIRMED');
  status('Review cancelled. No task executed.');missionProgress(0,'Review cancelled. Prepare a new mission when ready.');
 }catch(e){status(e.message);missionProgress(-1,'Cancellation not confirmed. Prepare a new review to continue.');}
 finally{busy=false;clearReview();}
});
$('tool').addEventListener('change',()=>{
 const tool=$('tool').value;
 const examples={'math.sum':['Comma-separated integers','12, 25, 8'],'math.summary':['Comma-separated integers','12, 25, 8'],'text.stats':['Text to analyze','Sample business notes'],'text.find':['JSON: text and query',JSON.stringify({text:'red blue red',query:'red'},null,2)],'data.columnTotals':['JSON: rectangular integer rows',JSON.stringify({rows:[[12,25],[8,5]]},null,2)]};
 const [label,value]=examples[tool];show('payload-label',label);$('payload').value=value;
 renderReceiptFreshness();
});
for(const id of ['objective','tool','payload'])$(id).addEventListener('input',()=>{renderReceiptFreshness();if(pending){clearReview();status('Inputs changed. Review again before execution.');missionProgress(0,'Inputs changed. Review the new inputs before approving.');}});
const media=matchMedia('(prefers-color-scheme: light)');
function applyAppearance(){
 const appearance=resolveAppearance($('theme').value,$('accent').value,media.matches);
 document.documentElement.dataset.theme=appearance.theme;document.documentElement.dataset.accent=appearance.accent;
 try{localStorage.setItem('eternyx-theme',$('theme').value);localStorage.setItem('eternyx-accent',$('accent').value);}catch{}
}
try{const theme=localStorage.getItem('eternyx-theme'),accent=localStorage.getItem('eternyx-accent');if(validTheme(theme))$('theme').value=theme;if(validAccent(accent))$('accent').value=accent;}catch{}
applyAppearance();$('theme').addEventListener('change',applyAppearance);$('accent').addEventListener('change',applyAppearance);media.addEventListener('change',()=>{if($('theme').value==='system')applyAppearance();});
renderReceiptFreshness();
document.addEventListener('keydown',e=>{if(e.key==='Escape'){const menu=document.querySelector('.preferences');if(menu.open){menu.open=false;menu.querySelector('summary').focus();}}});
try{const r=await fetch('/api/session');if(!r.ok)throw Error();const s=await r.json();token=s.token;planningEnabled=s.planningEnabled===true;chatEnabled=s.chatEnabled===true;show('chat-state',chatEnabled?'Configured':'Disabled');memoryEnabled=s.memoryEnabled===true;show('memory-state',memoryEnabled?'Enabled':'Disabled');show('memory-status',memoryEnabled?'Refresh to view saved notes.':'Set a private SQLite path before starting the runtime to enable memory.');show('planner-tag',planningEnabled?'Configured':'Disabled');show('model-state',planningEnabled?'Local model configured (availability checked on request).':'Local model disabled.');show('model-help',planningEnabled?'Requests are sent to your configured local Ollama model. Each request is independent. Review all proposed inputs.':'Local model disabled. Configure offline Ollama and restart the runtime to enable planning. Manual missions remain available.');show('connection','Online');status('Local runtime ready.');if(s.missionDemoEnabled===true)import('/mission-demo.js').then(({mountMissionDemo})=>mountMissionDemo(request)).catch(()=>{$('mission-demo').hidden=false;show('mission-demo-status','Background demo could not load.');});}catch{show('connection','Offline');show('planner-tag','Offline');show('chat-state','Offline');show('memory-state','Offline');status('Local runtime unavailable. Restart npm run web.');missionProgress(-1,'Local runtime unavailable. Restart npm run web to prepare a mission.');}refresh();
