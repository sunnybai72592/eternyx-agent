const $=id=>document.getElementById(id);
const MICRO=1000000;
const show=(id,v)=>{const node=$(id);if(node)node.textContent=typeof v==='string'?v:JSON.stringify(v,null,2);};
let session=null,pending=null,busy=false,chatTurns=[],sessionToken=readStoredToken(),agentThread=null;

function readStoredToken(){try{return sessionStorage.getItem('eternyx-preview-session');}catch{return null;}}
function storeToken(token){sessionToken=token;try{if(token)sessionStorage.setItem('eternyx-preview-session',token);else sessionStorage.removeItem('eternyx-preview-session');}catch{}}

async function request(path,body){
 const headers={'Content-Type':'application/json','X-Eternyx-Preview':'1'};
 if(sessionToken)headers['X-Eternyx-Preview-Session']=sessionToken;
 const r=await fetch(path,{method:'POST',headers,body:JSON.stringify(body)});
 let result={};
 try{result=await r.json();}catch{result={error:'INVALID_RESPONSE'};}
 if(!r.ok)throw Error(result.error||'REQUEST_FAILED');
 return result;
}
async function readSession(){
 const headers=sessionToken?{'X-Eternyx-Preview-Session':sessionToken}:{};
 const r=await fetch('/api/session',{headers});
 if(!r.ok)throw Error('PREVIEW_UNAVAILABLE');
 return r.json();
}
function applyAppearance(theme,accent){
 document.documentElement.dataset.theme=theme;
 document.documentElement.dataset.accent=accent;
}
function setBanner(state,text){
 const banner=$('banner');
 banner.dataset.state=state;
 banner.textContent=text;
}
// The per-account model budget the server enforces is shown before it runs
// out, not discovered by a refusal. A signed-out visitor has no budget line.
function renderBudget(s){
 const node=$('budget-state');
 if(!node)return;
 const q=s&&s.modelQuota;
 if(!q){node.hidden=true;node.textContent='';return;}
 node.hidden=false;
 const mins=Math.max(1,Math.ceil((q.resetsAt-Date.now())/60000));
 node.textContent='Model budget: '+q.remaining+' of '+q.limit+' model calls left this hour (resets in about '+mins+' min).';
}
function refresh(){
 const signedIn=!!session&&session.authenticated;
 $('chat-send').disabled=!signedIn||busy||!session.chatEnabled;
 $('chat-message').disabled=!signedIn||busy||!session.chatEnabled;
 $('chat-clear').disabled=busy;
 $('plan-button').disabled=!signedIn||busy||!session.planningEnabled;
 $('objective').disabled=busy||!signedIn;
 $('tool').disabled=busy||!signedIn;
 $('payload').disabled=busy||!signedIn;
 $('review-button').disabled=!signedIn||busy;
 $('memory-save').disabled=!signedIn||busy||!session.memoryEnabled;
 $('memory-load').disabled=!signedIn||busy||!session.memoryEnabled;
 $('history-load').disabled=!signedIn||busy||!session.historyEnabled;
 $('memory-kind').disabled=busy||!signedIn;
 $('memory-title').disabled=busy||!signedIn;
 $('memory-body').disabled=busy||!signedIn;
 $('display-name').disabled=busy||!signedIn;
 $('theme').disabled=busy||!signedIn;
 $('accent').disabled=busy||!signedIn;
 $('profile-save').disabled=busy||!signedIn;
 $('confirmation').disabled=!pending||busy;
 $('execute').disabled=!pending||busy||!$('confirmation').checked;
 $('cancel').disabled=!pending||busy;
 // The agent surface is only live when the runtime has both a place to keep
 // its threads and a model to plan with. Otherwise the buttons stay off and
 // the state says why.
 const agentOn=!!session?.museEnabled&&!!session?.musePlannerEnabled;
 $('agent-run').disabled=!signedIn||busy||!agentOn;
 $('agent-goal').disabled=busy||!signedIn;
 $('agent-approve').disabled=busy||!agentThread;
 $('agent-deny').disabled=busy||!agentThread;
}
function drawChat(role,text){
 const p=document.createElement('p');
 p.className='message '+role;
 p.textContent=text;
 const log=$('chat-log');
 log.append(p);
 while(log.children.length>20)log.firstElementChild.remove();
 log.scrollTop=log.scrollHeight;
}
function renderItems(id,items){
 const target=$(id);
 target.replaceChildren();
 for(const item of items){
  const node=document.createElement('div');
  node.className='summary-item'+(item.verified?' verified':'');
  const heading=document.createElement('strong');
  heading.textContent=item.title;
  const detail=document.createElement('p');
  detail.textContent=item.detail;
  node.append(heading,detail);
  target.append(node);
 }
}
function taskSummary(task){
 const detail=JSON.stringify(task.input);
 return {title:task.id+' · '+task.tool,detail:detail.length>400?detail.slice(0,400)+'…':detail,verified:false};
}
function receiptSummary(receipt){
 return {title:receipt.taskId+' · '+receipt.tool,detail:JSON.stringify(receipt.output),verified:receipt.status==='verified'};
}
function presentReview(value){
 pending=value;
 $('review-summary').replaceChildren();
 for(const task of value.mission.tasks){
  const item=document.createElement('div');
  item.className='summary-item';
  const heading=document.createElement('strong');
  heading.textContent=task.id+' · '+task.tool;
  const detail=document.createElement('p');
  detail.textContent=JSON.stringify(task.input);
  item.append(heading,detail);
  $('review-summary').append(item);
 }
 show('preview',value.mission);
 show('review-state','Awaiting approval');
 $('confirmation').checked=false;
 refresh();
}
function clearReview(){
 pending=null;
 show('preview','Nothing to review yet. Pick an example above, describe an objective, or use the manual mission form — the plan will appear here for your approval.');
 $('review-summary').replaceChildren();
 show('review-state','No review');
 $('confirmation').checked=false;
 refresh();
}
function buildMission(){
 const tool=$('tool').value;
 const payload=$('payload').value;
 let input;
 if(tool==='math.sum'||tool==='math.summary'){
  const parts=payload.split(',').map(x=>x.trim());
  if(parts.length>1000||parts.some(x=>!/^[-+]?\d+$/.test(x)||!Number.isSafeInteger(Number(x))||Math.abs(Number(x))>1e9))throw Error('Enter up to 1,000 comma-separated integers, each within ±1 billion.');
  input={values:parts.map(Number)};
 }else if(tool==='text.stats')input={text:payload};
 else if(tool==='text.find'||tool==='data.columnTotals'){
  try{input=JSON.parse(payload);}catch{throw Error('Enter a valid JSON object with the required fields.');}
 }else throw Error('Unknown tool.');
 return {objective:'Manual computation with '+tool,tasks:[{id:'task-1',tool,input}]};
}
function signedInView(){
 $('account-gate').hidden=true;
 $('workspace').hidden=false;
 $('sign-out').hidden=false;
 $('account-state').textContent=session.account.displayName+' · '+session.account.email;
 $('display-name').value=session.account.displayName;
 $('theme').value=session.account.theme;
 $('accent').value=session.account.accent;
 applyAppearance(session.account.theme,session.account.accent);
}
function signedOutView(){
 $('account-gate').hidden=false;
 $('workspace').hidden=true;
 $('sign-out').hidden=true;
 $('account-state').textContent='Not signed in';
 clearReview();
 agentThread=null;
 $('agent-approval').hidden=true;
 $('agent-steps').replaceChildren();
 show('agent-status','Sign in to give the agent a goal.');
}
function showForm(id){
 $('sign-in-form').hidden=id!=='sign-in';
 $('sign-up-form').hidden=id!=='sign-up';
}
$('show-sign-in').addEventListener('click',()=>showForm('sign-in'));
$('show-sign-up').addEventListener('click',()=>showForm('sign-up'));

$('sign-in-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if(busy)return;
 busy=true;refresh();
 show('account-status','Signing in…');
 try{
  const result=await request('/api/account/sign-in',{email:$('sign-in-email').value.trim(),password:$('sign-in-password').value});
  storeToken(result.sessionToken);
  session=await readSession();
  signedInView();
  show('account-status','Signed in.');
  await loadMemory();
  await loadMissions();
 }catch(error){show('account-status',signInMessage(error.message));}
 finally{busy=false;refresh();}
});
$('sign-up-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if(busy)return;
 busy=true;refresh();
 show('account-status','Creating the account…');
 try{
  const name=$('sign-up-name').value.trim();
  const body=name?{email:$('sign-up-email').value.trim(),password:$('sign-up-password').value,displayName:name}:{email:$('sign-up-email').value.trim(),password:$('sign-up-password').value};
  const result=await request('/api/account/register',body);
  storeToken(result.sessionToken);
  session=await readSession();
  signedInView();
  show('account-status','Account created and signed in.');
 }catch(error){show('account-status',signUpMessage(error.message));}
 finally{busy=false;refresh();}
});
function signInMessage(code){
 if(code==='INVALID_CREDENTIALS')return 'That email and password do not match an account.';
 if(code==='INVALID_PASSWORD')return 'Passwords are at least 12 characters.';
 if(code==='INVALID_EMAIL')return 'Enter a valid email address.';
 if(code==='PREVIEW_RATE_LIMITED')return 'Too many requests. Wait a minute and try again.';
 return 'Sign-in failed: '+code;
}
function signUpMessage(code){
 if(code==='ACCOUNT_EXISTS')return 'An account already uses that email. Sign in instead.';
 if(code==='INVALID_PASSWORD')return 'Passwords are at least 12 characters.';
 if(code==='INVALID_EMAIL')return 'Enter a valid email address.';
 if(code==='ACCOUNT_CAPACITY')return 'This preview account store is full. An operator has to reset it.';
 if(code==='INVALID_DISPLAY_NAME')return 'Display names are at most 64 characters.';
 return 'Sign-up failed: '+code;
}
$('sign-out').addEventListener('click',async()=>{
 if(busy)return;
 busy=true;refresh();
 try{
  await request('/api/account/sign-out',{});
  storeToken(null);
  session=await readSession();
  signedOutView();
  show('account-status','Signed out.');
 }catch(error){show('account-status','Sign-out failed: '+error.message);}
 finally{busy=false;refresh();}
});
$('profile-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if(busy)return;
 busy=true;refresh();
 show('profile-status','Saving…');
 try{
  await request('/api/account/profile',{displayName:$('display-name').value.trim(),theme:$('theme').value,accent:$('accent').value});
  session=await readSession();
  applyAppearance(session.account.theme,session.account.accent);
  $('account-state').textContent=session.account.displayName+' · '+session.account.email;
  show('profile-status','Profile saved.');
 }catch(error){show('profile-status','Could not save the profile: '+error.message);}
 finally{busy=false;refresh();}
});
$('theme').addEventListener('change',()=>applyAppearance($('theme').value,$('accent').value));
$('accent').addEventListener('change',()=>applyAppearance($('theme').value,$('accent').value));

$('sign-out-everywhere').addEventListener('click',async()=>{
 if(busy)return;
 busy=true;refresh();
 show('profile-status','Signing out everywhere…');
 try{
  await request('/api/account/sign-out-everywhere',{});
  storeToken(null);
  session=await readSession();
  signedOutView();
  show('account-status','Signed out on every device.');
 }catch(error){show('profile-status','Could not sign out everywhere: '+error.message);}
 finally{busy=false;refresh();}
});
$('delete-account').addEventListener('click',async()=>{
 if(busy)return;
 const password=prompt('Confirm your password to delete this account.');
 if(!password)return;
 busy=true;refresh();
 show('profile-status','Deleting the account…');
 try{
  await request('/api/account/delete',{password});
  storeToken(null);
  session=await readSession();
  signedOutView();
  show('account-status','The account and its saved notes were deleted.');
 }catch(error){show('profile-status','Could not delete the account: '+error.message);}
 finally{busy=false;refresh();}
});
$('chat-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if(busy||!session?.chatEnabled)return;
 const message=$('chat-message').value.trim();
 if(!message)return;
 busy=true;refresh();
 show('chat-status','Generating a local response. No action authorized.');
 drawChat('user',message);
 $('chat-message').value='';
 try{
  const result=await request('/api/chat',{message});
  if(result.state!=='answered'||result.executed!==false||typeof result.reply!=='string')throw Error('INVALID_CHAT_RESPONSE');
  drawChat('assistant',result.reply);
  chatTurns=[...chatTurns,{role:'user',text:message},{role:'assistant',text:result.reply}].slice(-4);
  if(result.modelQuota)session.modelQuota=result.modelQuota;
  renderBudget(session);
  show('chat-status','Model-generated reply. No tool executed.');
 }catch(error){show('chat-status','Could not generate a reply: '+error.message);}
 finally{busy=false;refresh();}
});
$('chat-clear').addEventListener('click',()=>{if(!busy){chatTurns=[];$('chat-log').replaceChildren();show('chat-status','Temporary chat cleared.');refresh();}});

// Example chips fill the objective so a first-time visitor never faces a blank
// box. They only pre-fill text; the plan still needs the operator to sign in,
// review it, and approve it.
for(const chip of document.querySelectorAll('.chip[data-objective]')){
 chip.addEventListener('click',()=>{
  const field=$('objective');
  field.value=chip.dataset.objective;
  if(session?.planningEnabled){field.focus();}
  $('planner').scrollIntoView({behavior:'smooth',block:'start'});
  if(!session?.authenticated)show('plan-status','Sign in above, then press “Propose mission”.');
 });
}
$('plan-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if(busy||!session?.planningEnabled)return;
 const objective=$('objective').value.trim();
 if(!objective)return;
 busy=true;clearReview();refresh();
 show('plan-status','Requesting a local model proposal. No execution authorized.');
 try{
  const result=await request('/api/plan',{objective});
  if(result.modelQuota)session.modelQuota=result.modelQuota;
  renderBudget(session);
  if(result.state==='unsupported')show('plan-status','No supported plan: '+result.reason);
  else if(result.state==='awaiting_review'){presentReview(result);show('plan-status','Proposal ready. Review every input before approving.');}
  else throw Error('INVALID_PLAN_RESPONSE');
 }catch(error){show('plan-status','Planning failed: '+error.message);}
 finally{busy=false;refresh();}
});
$('manual-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if(busy)return;
 busy=true;clearReview();refresh();
 try{
  presentReview(await request('/api/review',buildMission()));
  show('manual-status','Review ready. Explicit approval required.');
 }catch(error){show('manual-status',error.message);}
 finally{busy=false;refresh();}
});
$('tool').addEventListener('change',()=>{
 const examples={'math.sum':['Comma-separated integers','12, 25, 8'],'math.summary':['Comma-separated integers','12, 25, 8'],'text.stats':['Text to analyze','Sample business notes'],'text.find':['JSON: text and query',JSON.stringify({text:'red blue red',query:'red'},null,2)],'data.columnTotals':['JSON: rectangular integer rows',JSON.stringify({rows:[[12,25],[8,5]]},null,2)]};
 const [label,value]=examples[$('tool').value];
 show('payload-label',label);
 $('payload').value=value;
});
$('confirmation').addEventListener('change',refresh);
$('execute').addEventListener('click',async()=>{
 if(!pending||busy||!$('confirmation').checked)return;
 const review=pending;
 busy=true;refresh();
 show('status','Execution requested. Waiting for the local runtime to return receipts.');
 try{
  const result=await request('/api/execute',{reviewId:review.reviewId,reviewHash:review.reviewHash,confirmation:'APPROVE '+review.reviewHash});
  show('output',result.result??result);
  if(Array.isArray(result.result?.receipts))renderItems('receipt-summary',result.result.receipts.map(receiptSummary));
  const verified=result.result?.receipts?.every(r=>r.status==='verified')===true;
  show('status',verified?'All '+result.result.receipts.length+' task receipts were verified by the local runtime.':'The response did not confirm verified receipts. Inspect the record.');
  if(session?.historyEnabled)await loadMissions();
 }catch(error){show('status','Execution not confirmed: '+error.message);}
 finally{busy=false;clearReview();}
});
$('cancel').addEventListener('click',async()=>{
 if(!pending||busy)return;
 const review=pending;
 busy=true;refresh();
 try{
  const result=await request('/api/cancel',{reviewId:review.reviewId,reviewHash:review.reviewHash});
  if(result.state!=='cancelled')throw Error('CANCELLATION_NOT_CONFIRMED');
  show('status','Review cancelled. No task executed.');
 }catch(error){show('status','Cancellation not confirmed: '+error.message);}
 finally{busy=false;clearReview();}
});
// The agent panel. It renders what the agent actually did: the plan it ran,
// the evidence each step produced, and the question it is waiting on.
function renderAgent(result){
 agentThread=null;
 const list=$('agent-steps');
 list.replaceChildren();
 const thread=result.thread||null;
 const plan=thread?.plan;
 if(plan&&Array.isArray(plan.steps)){
  for(const step of plan.steps){
   const item=document.createElement('div');
   item.className='summary-item';
   const heading=document.createElement('strong');
   heading.textContent=step.kind==='tool'?(step.tool+' · '+step.title):(step.kind==='respond'?('Answer · '+step.title):('Approval · '+step.title));
   const detail=document.createElement('p');
   detail.textContent=step.kind==='tool'?JSON.stringify(step.input):(step.kind==='respond'?step.text:step.question);
   item.append(heading,detail);
   list.append(item);
  }
 }
 const evidence=Array.isArray(result.evidence)?result.evidence:[];
 for(const receipt of evidence){
  const item=document.createElement('div');
  item.className='summary-item'+(receipt.status==='verified'?' verified':'');
  const heading=document.createElement('strong');
  heading.textContent=receipt.tool+' · '+receipt.status;
  const detail=document.createElement('p');
  // The verified output is what answers the question; the hash is what lets
  // it be re-checked.
  const output=receipt.output===null||receipt.output===undefined?'':JSON.stringify(receipt.output);
  detail.textContent=output+(receipt.outputHash?' · evidence '+String(receipt.outputHash).slice(0,16):'');
  item.append(heading,detail);
  list.append(item);
 }
 if(result.state==='waiting'){
  agentThread={threadId:result.threadId,approvalId:result.approvalId};
  $('agent-approval').hidden=false;
  show('agent-status','The agent needs your decision before it continues: '+String(result.question||''));
  show('agent-state','Needs approval');
 }else if(result.state==='done'){
  $('agent-approval').hidden=true;
  show('agent-state','Done');
  show('agent-status',String(result.text||''));
 }else{
  $('agent-approval').hidden=true;
  show('agent-state','Stopped');
  show('agent-status','The agent stopped: '+(result.code||'the run did not complete')+'. Nothing was claimed as done.');
 }
 refresh();
}
$('agent-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if(busy||!session?.museEnabled||!session?.musePlannerEnabled)return;
 const goal=$('agent-goal').value.trim();
 if(!goal)return;
 busy=true;refresh();
 show('agent-status','Planning the goal. No action outside the local tools is authorized.');
 try{
  const result=await request('/api/muse/goal',{objective:goal});
  if(result.modelQuota){session.modelQuota=result.modelQuota;renderBudget(session);}
  if(!['done','waiting','failed'].includes(result.state))throw Error('INVALID_AGENT_RESPONSE');
  renderAgent(result);
 }catch(error){show('agent-status','The agent could not run: '+error.message);}
 finally{busy=false;refresh();}
});
$('agent-approve').addEventListener('click',async()=>{
 if(busy||!agentThread)return;
 const thread=agentThread;
 busy=true;refresh();
 try{
  const result=await request('/api/muse/approve',{threadId:thread.threadId,approvalId:thread.approvalId,confirmation:'APPROVE '+thread.approvalId});
  renderAgent(result);
 }catch(error){show('agent-status','The approval was not accepted: '+error.message);}
 finally{busy=false;refresh();}
});
$('agent-deny').addEventListener('click',async()=>{
 if(busy||!agentThread)return;
 const thread=agentThread;
 busy=true;refresh();
 try{
  const result=await request('/api/muse/deny',{threadId:thread.threadId,approvalId:thread.approvalId,confirmation:'DENY '+thread.approvalId});
  renderAgent(result);
 }catch(error){show('agent-status','The refusal was not accepted: '+error.message);}
 finally{busy=false;refresh();}
});

async function loadMemory(){
 if(!session?.memoryEnabled)return;
 try{
  const result=await request('/api/memory/list',{});
  const list=$('memory-list');
  list.replaceChildren();
  if(!result.records.length){show('memory-status','No saved notes yet.');return;}
  for(const record of result.records){
   const item=document.createElement('div');
   item.className='summary-item';
   const heading=document.createElement('strong');
   heading.textContent=record.title+' · '+record.kind;
   const body=document.createElement('p');
   body.textContent=record.body;
   const remove=document.createElement('button');
   remove.type='button';
   remove.className='secondary';
   remove.textContent='Delete note';
   remove.addEventListener('click',async()=>{
    if(busy)return;
    busy=true;refresh();
    try{await request('/api/memory/remove',{id:record.id,revision:record.revision});await loadMemory();}
    catch(error){show('memory-status','Could not delete the note: '+error.message);}
    finally{busy=false;refresh();}
   });
   item.append(heading,body,remove);
   list.append(item);
  }
  show('memory-status',result.records.length+' saved note(s).');
 }catch(error){show('memory-status','Could not load notes: '+error.message);}
}
async function getJson(path){
 const headers={'X-Eternyx-Preview':'1'};
 if(sessionToken)headers['X-Eternyx-Preview-Session']=sessionToken;
 const r=await fetch(path,{method:'GET',headers});
 let result={};
 try{result=await r.json();}catch{result={error:'INVALID_RESPONSE'};}
 if(!r.ok)throw Error(result.error||'REQUEST_FAILED');
 return result;
}
function formatWhen(at){
 if(typeof at!=='number'||!Number.isFinite(at))return '';
 const when=new Date(at);
 if(Number.isNaN(when.getTime()))return '';
 return when.toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
}
async function loadMissions(){
 if(!session?.historyEnabled)return;
 try{
  const result=await getJson('/api/missions');
  const list=$('history-list');
  list.replaceChildren();
  const s=result.summary||{};
  if(!result.missions.length){show('history-summary','No missions executed yet. Approve and run a mission and it will appear here.');return;}
  for(const m of result.missions){
   // Each mission is a disclosure so the record is scannable when collapsed
   // and inspectable when opened. The task graph shown is the one that was
   // stored, which is exactly what Replay would review again.
   const item=document.createElement('details');
   item.className='history-item'+(m.status==='completed'?' verified':'');
   const summary=document.createElement('summary');
   const heading=document.createElement('strong');
   heading.textContent=m.objective.length>90?m.objective.slice(0,90)+'…':m.objective;
   const when=document.createElement('span');
   when.className='history-when';
   when.textContent=formatWhen(m.at);
   const tag=document.createElement('span');
   tag.className='tag';
   tag.textContent=m.status;
   summary.append(heading,when,tag);
   item.append(summary);
   const cost=(m.costMicro/MICRO).toFixed(6);
   const meta=document.createElement('p');
   meta.className='history-meta';
   meta.textContent=m.verifiedCount+'/'+m.taskCount+' tasks verified · '+cost+' micro-USD';
   item.append(meta);
   const tasks=Array.isArray(m.tasks)?m.tasks:[];
   if(tasks.length){
    const taskList=document.createElement('ul');
    taskList.className='history-tasks';
    for(const task of tasks){
     const row=document.createElement('li');
     const name=document.createElement('strong');
     name.textContent=task.id+' · '+task.tool;
     const input=document.createElement('code');
     const text=JSON.stringify(task.input);
     input.textContent=text.length>200?text.slice(0,200)+'…':text;
     row.append(name,input);
     taskList.append(row);
    }
    item.append(taskList);
    // Replay loads the stored task graph into a fresh review. It never
    // executes: the operator approves it again, exactly as a new plan.
    const replay=document.createElement('button');
    replay.type='button';
    replay.className='secondary';
    replay.textContent='Review this again';
    replay.addEventListener('click',async()=>{
     if(busy)return;
     busy=true;refresh();
     try{const value=await request('/api/missions/replay',{missionId:m.missionId});presentReview(value);show('history-summary','Loaded a replay of “'+(m.objective.length>60?m.objective.slice(0,60)+'…':m.objective)+'”. Nothing has run — review the plan and approve it to run again.');}
     catch(error){show('history-summary','Could not replay the mission: '+error.message);}
     finally{busy=false;refresh();}
    });
    item.append(replay);
   }else{
    // A row recorded before the task graph was stored is shown but not
    // replayable, and it says so instead of offering a button that fails.
    const note=document.createElement('p');
    note.className='history-meta';
    note.textContent='This mission was recorded before its task list was kept, so it can be read but not replayed.';
    item.append(note);
   }
   list.append(item);
  }
  show('history-summary',(s.total||0)+' mission(s) · '+(s.completed||0)+' completed · '+(s.verified||0)+' tasks verified · '+((s.costMicro||0)/MICRO).toFixed(6)+' micro-USD total');
 }catch(error){show('history-summary','Could not load history: '+error.message);}
}
$('history-load').addEventListener('click',async()=>{if(busy)return;busy=true;refresh();try{await loadMissions();}finally{busy=false;refresh();}});
$('memory-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if(busy||!session?.memoryEnabled)return;
 busy=true;refresh();
 show('memory-status','Saving…');
 try{
  await request('/api/memory/save',{kind:$('memory-kind').value,title:$('memory-title').value,body:$('memory-body').value});
  $('memory-title').value='';
  $('memory-body').value='';
  await loadMemory();
 }catch(error){show('memory-status','Could not save the note: '+error.message);}
 finally{busy=false;refresh();}
});
$('memory-load').addEventListener('click',()=>{if(!busy)loadMemory();});

(async()=>{
 try{
  session=await readSession();
  show('chat-state',session.chatEnabled?(session.chatLocality==='remote'?'Hosted model':'Local model'):'Disabled');
   show('planner-state',session.planningEnabled?'Local model':'Disabled');
   show('agent-state',session.museEnabled?(session.musePlannerEnabled?'On':'No model'):'Off');
  show('memory-state',session.memoryEnabled?'Enabled':'Disabled');
  show('history-state',session.historyEnabled?'On':'Disabled');
  const hosted=session.chatLocality==='remote';
  setBanner('ready',session.banner+' Model: '+(session.model?session.model:'not configured')+'. Tools: '+session.tools.length+' local computations. No external channels, no host execution.'+(hosted?' Chat runs on a hosted provider, so your messages leave this machine.':''));
  if(hosted){
   const note=$('chat-note');
   if(note)note.textContent='This chat is answered by a hosted model provider. Your message is screened, then sent off this machine, and the provider may keep it. It still has no web, file, account or payment access and never executes anything.';
  }
  if(session.authenticated)signedInView();else signedOutView();
  renderBudget(session);
  if(session.authenticated&&session.memoryEnabled)await loadMemory();
 }catch{
  setBanner('limited','The preview runtime is unavailable. Start the local preview server and reload.');
  show('account-status','The preview runtime is unavailable.');
  show('chat-state','Offline');
   show('planner-state','Offline');
   show('agent-state','Offline');
  show('memory-state','Offline');
  show('history-state','Offline');
 }
 refresh();
})();
