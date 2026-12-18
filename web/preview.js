const $=id=>document.getElementById(id);
const MICRO=1000000;
// The example goal the attach menu offers. It is a fixed string, so what the
// menu puts in the composer is always the same and always readable.
const EXAMPLE_GOAL='Compute the sum of 480 and 512.';
const show=(id,v)=>{const node=$(id);if(node)node.textContent=typeof v==='string'?v:JSON.stringify(v,null,2);};
let session=null,pending=null,busy=false,chatTurns=[],sessionToken=readStoredToken(),agentThread=null;
let mode='agent',threads=[],turnCount=0,attachedNote=null;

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
async function getJson(path){
  const headers={'X-Eternyx-Preview':'1'};
  if(sessionToken)headers['X-Eternyx-Preview-Session']=sessionToken;
  const r=await fetch(path,{method:'GET',headers});
  let result={};
  try{result=await r.json();}catch{result={error:'INVALID_RESPONSE'};}
  if(!r.ok)throw Error(result.error||'REQUEST_FAILED');
  return result;
}
function applyAppearance(theme,accent){
 // "System" follows the operating system. The page has three real looks and
 // the system setting picks one of them rather than opening a fourth empty
 // one.
 const resolved=theme==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):theme;
 document.documentElement.dataset.theme=resolved;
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

// The four surfaces of the preview, one per section of the rail. Only one is
// on screen at a time, so a person reads one thing at a time.
function showStage(name){
  for(const stage of document.querySelectorAll('.stage')){
    const active=stage.dataset.stage===name;
    stage.classList.toggle('is-active',active);
    stage.hidden=!active;
  }
  for(const button of document.querySelectorAll('.rail-button')){
    const active=button.dataset.stage===name;
    button.classList.toggle('is-active',active);
    if(active)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');
  }
}
for(const button of document.querySelectorAll('.rail-button')){
  button.addEventListener('click',()=>showStage(button.dataset.stage));
}
function refresh(){
  const signedIn=!!session&&session.authenticated;
  const agentOn=!!session?.museEnabled&&!!session?.musePlannerEnabled;
  $('chat-send').disabled=!signedIn||busy||(mode==='agent'?!agentOn:!session.chatEnabled);
  $('objective').disabled=busy||!signedIn;
  $('chat-clear').disabled=busy;
  $('plan-button').disabled=!signedIn||busy||!session.planningEnabled;
  $('plan-objective').disabled=busy||!signedIn;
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
  $('mode-agent').disabled=busy||!signedIn||!agentOn;
  $('mode-ask').disabled=busy||!signedIn||!session.chatEnabled;
  $('chat-mic').disabled=true;
}
function setMode(next){
  mode=next;
  $('mode-agent').classList.toggle('is-active',mode==='agent');
  $('mode-ask').classList.toggle('is-active',mode==='ask');
  $('mode-agent').setAttribute('aria-pressed',String(mode==='agent'));
  $('mode-ask').setAttribute('aria-pressed',String(mode==='ask'));
  $('objective').placeholder=mode==='agent'?'Message':'Ask the local model';
  refresh();
}

// ==========================================================================
// The conversation.
// Every turn is a block: the person's message on the right in the warm
// tone, the agent's on the left in the neutral one, with the agent's mark
// and name above its bubble.
// ==========================================================================
// The agent's mark and name sit on the top edge of its bubble, the way the
// reference assistant shows them: a round portrait with the name beside it,
// so a person can see who is talking before they read what it said.
function avatar(){
 const node=document.createElement('div');
 node.className='avatar';
 node.setAttribute('aria-hidden','true');
 const image=document.createElement('img');
 image.className='avatar-img';
 image.src='/agent-avatar.png';
 image.alt='';
 image.width=44;
 image.height=44;
 // If the mark cannot be loaded the turn still reads: the fallback is the
 // product's own shield, not a broken image.
 image.addEventListener('error',()=>{
  image.remove();
  node.classList.add('avatar-fallback');
  node.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 6.5 8v5.5c0 3.3 2.3 6 5.5 7 3.2-1 5.5-3.7 5.5-7V8L12 3.5Z"/><path d="M9.5 13.5 11 15l3.5-3.5"/></svg>';
 });
 node.append(image);
 return node;
}
function agentHead(){
 const head=document.createElement('div');
 head.className='turn-head';
 const name=document.createElement('span');
 name.className='turn-name';
 name.textContent='ETERNYX';
 head.append(avatar(),name);
 return head;
}
// The agent's own opening turn.
//
// An empty conversation with nothing in it is not an assistant, it is a text
// box. The agent says hello in its own turn — with its portrait on the edge
// of the bubble, the way it looks once it has answered — and says plainly
// what it will do and what it will not do without being asked.
function renderGreeting(){
 const holder=$('chat-greeting');
 if(!holder)return;
 const turn=document.createElement('div');
 turn.className='turn agent';
 turn.append(agentHead());
 const bubble=document.createElement('div');
 bubble.className='bubble';
 bubble.textContent='I am ETERNYX. Give me an outcome and I will show you the exact plan, the evidence behind it and every decision it needs before anything runs. I work on this machine only: no web, no files of yours, no accounts, no payments.';
 turn.append(bubble);
 holder.replaceChildren(turn);
}
function addTurn(role,text){
 const turn=document.createElement('div');
 turn.className='turn '+role;
 const bubble=document.createElement('div');
 bubble.className='bubble';
 bubble.textContent=text;
 if(role==='agent')turn.append(agentHead());
 turn.append(bubble);
 const log=$('chat-log');
 log.append(turn);
 while(log.children.length>40)log.firstElementChild.remove();
  return turn;
}
function addCard(turn,heading,rows){
 const card=document.createElement('div');
 card.className='inline-card';
 const title=document.createElement('h3');
 title.textContent=heading;
 card.append(title);
 for(const row of rows){
  const line=document.createElement('div');
  line.className='card-row';
  const strong=document.createElement('strong');
  strong.textContent=row.title;
  const span=document.createElement('span');
  span.textContent=row.detail;
  line.append(strong,span);
  card.append(line);
 }
 // The card sits inside the message it belongs to: a plan, a piece of
 // evidence or an approval is part of that turn, the way a document
 // attachment is part of a message.
 const bubble=turn.querySelector('.bubble');
 bubble.append(card);
 return card;
}
function scrollThread(){
 const scroller=document.querySelector('.thread-scroll');
 if(scroller)scroller.scrollTop=scroller.scrollHeight;
}

// A document that travels with a message is drawn as a card inside it, and
// it is shown in the person's own turn, the way an assistant shows what was
// attached. The text of the note is sent with the message as well, so what
// the person sees and what the agent receives are the same thing.
function addDocCard(turn,note){
 const card=document.createElement('div');
 card.className='inline-card doc-card';
 const title=document.createElement('h3');
 title.textContent='Attached note';
 const row=document.createElement('div');
 row.className='card-row';
 const strong=document.createElement('strong');
 strong.textContent=note.title;
 const span=document.createElement('span');
 span.textContent=note.body;
 row.append(strong,span);
 card.append(title,row);
 const bubble=turn.querySelector('.bubble');
 bubble.append(card);
 return card;
}
// The attachment waiting on the composer. It can be taken off again before
// the message is sent, and nothing is sent until it is.
function renderAttachments(){
 const holder=$('chat-attachments');
 if(!holder)return;
 holder.replaceChildren();
 holder.hidden=!attachedNote;
 if(!attachedNote)return;
 const card=document.createElement('div');
 card.className='doc-card';
 const name=document.createElement('strong');
 name.textContent=attachedNote.title;
 const body=document.createElement('span');
 body.textContent=attachedNote.body;
 const remove=document.createElement('button');
 remove.type='button';
 remove.className='secondary';
 remove.textContent='Remove';
 remove.addEventListener('click',()=>{
  attachedNote=null;
  renderAttachments();
  show('attach-status','The note was taken off the message.');
 });
 card.append(name,body,remove);
 holder.append(card);
}

// ==========================================================================
// The reviewed mission path: a plan is proposed, reviewed and approved.
// ==========================================================================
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
  // A plan that needs a decision is the one thing worth interrupting for,
  // so the review surface comes forward rather than waiting to be found.
  showStage('missions');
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

// ==========================================================================
// The agent loop in the conversation.
// The plan comes from the model, the executor is the only thing that acts,
// and the evidence shown is the receipt each verified step produced.
// ==========================================================================
// The verdict of a run, in words a person can act on. The lifecycle status
// says where the loop stopped; the verdict says what was really achieved.
const VERDICT_LABEL={
 answered:'Answered',
 verified:'Verified',
 partial:'Partly done',
 waiting:'Waiting for your decision',
 blocked:'Blocked',
 failed:'Not achieved'
};
function outcomeView(result){
 const outcome=result.outcome||null;
 const thread=result.thread||null;
 return {
  verdict:outcome?.verdict??thread?.verdict??null,
  summary:outcome?.summary??thread?.summary??null,
  outstanding:outcome?.outstanding??thread?.outstanding??[],
  contradictions:outcome?.contradictions??thread?.contradictions??[],
  nextAction:outcome?.nextAction??thread?.nextAction??null,
  claim:outcome?.claim??result.text??thread?.outcome??null
 };
}
function renderAgentTurn(result){
 const turn=document.createElement('div');
 turn.className='turn agent';
 turn.append(agentHead());
 const bubble=document.createElement('div');
 bubble.className='bubble';
 turn.append(bubble);
 const view=outcomeView(result);
 if(view.verdict||view.summary){
  const rows=[];
  rows.push({title:view.verdict?(VERDICT_LABEL[view.verdict]||view.verdict):'Outcome',detail:view.summary||''});
  if(view.claim)rows.push({title:'The agent said',detail:view.claim});
  for(const item of view.outstanding||[])rows.push({title:'Outstanding · '+(item.id||'step'),detail:(item.statement||'')+(item.reason?' ('+item.reason+')':'')});
  for(const item of view.contradictions||[])rows.push({title:'Contradiction · '+(item.type||'note'),detail:item.detail||''});
  if(view.nextAction)rows.push({title:'Next',detail:view.nextAction});
  const card=addCard(turn,'Outcome',rows);
  if(view.verdict==='verified'||view.verdict==='answered')card.classList.add('verified');
 }
 const thread=result.thread||null;
 const plan=thread?.plan;
 if(plan&&Array.isArray(plan.steps)){
   const rows=[];
   for(const step of plan.steps){
    const detail=step.kind==='tool'?JSON.stringify(step.input):(step.kind==='respond'?String(step.text??''):String(step.question??''));
    rows.push({title:step.kind==='tool'?(step.tool+' · '+step.title):(step.kind==='respond'?('Answer · '+step.title):('Approval · '+step.title)),detail});
   }
   addCard(turn,'Plan',rows);
  }
  const evidence=Array.isArray(result.evidence)?result.evidence:[];
  if(evidence.length){
   const rows=[];
   for(const receipt of evidence){
    const output=receipt.output===null||receipt.output===undefined?'':JSON.stringify(receipt.output);
    rows.push({title:receipt.tool+' · '+receipt.status,detail:output+(receipt.outputHash?' · evidence '+String(receipt.outputHash).slice(0,16):'')});
   }
   const card=addCard(turn,'Evidence',rows);
   card.classList.add('verified');
  }
const log=$('chat-log');
  log.append(turn);
  while(log.children.length>40)log.firstElementChild.remove();
  return turn;
 }
 function agentReply(turn,text){
  const bubble=turn.querySelector('.bubble');
  const line=document.createElement('p');
  line.textContent=text;
  bubble.insertBefore(line,bubble.firstChild);
}
function renderApproval(turn,result){
  const card=document.createElement('div');
  card.className='inline-card';
  const title=document.createElement('h3');
  title.textContent='Approval needed';
  const question=document.createElement('p');
  question.textContent=String(result.question||'The agent needs your decision before it continues.');
  const actions=document.createElement('div');
  actions.className='inline-actions';
  // The action being authorised is shown with the question, so the decision
  // is made about the same amount and the same destination the goal named.
  const action=result.action||result.thread?.approval?.action||null;
  if(action){
   const detail=document.createElement('p');
   detail.className='approval-action';
   const parts=[];
   if(action.capability)parts.push(String(action.capability));
   if(action.destination)parts.push('to '+String(action.destination));
   if(action.amount!==undefined&&action.amount!==null)parts.push('for '+String(action.amount));
   detail.textContent=parts.join(' · ');
   if(detail.textContent)card.append(detail);
  }
  const approve=document.createElement('button');
  approve.type='button';
  approve.id='agent-approve';
  approve.textContent='Approve';
  const deny=document.createElement('button');
  deny.type='button';
  deny.id='agent-deny';
  deny.className='secondary';
  deny.textContent='Refuse';
  actions.append(approve,deny);
  card.append(title,question,actions);
  turn.querySelector('.bubble').append(card);
  return {approve,deny};
}
function agentSummary(result){
 // The summary is composed from the evidence and the gaps, so it is what the
 // person reads. The agent's own words are shown as its claim, inside the
 // turn, and never stand in for the outcome.
 if(result.summary)return String(result.summary);
 if(result.state==='waiting')return 'The agent is waiting for your decision before it continues.';
 if(result.state==='done')return String(result.text||'The goal was answered.');
 return 'The agent stopped: '+(result.code||'the run did not complete')+'. Nothing was claimed as done.';
}
function agentThreadFrom(result){
 // The buttons are offered only while the approval can still be used: a
 // thread that is waiting on something else, or an approval that was already
 // granted or refused, gets no buttons at all.
 if(result.state!=='waiting')return null;
 const approval=result.thread?.approval||null;
 if(!approval||approval.pending!==true)return null;
 if(typeof approval.approvalId!=='string')return null;
 return {threadId:result.threadId,approvalId:approval.approvalId};
}
async function runAgentGoal(objective){
  const result=await request('/api/muse/goal',{objective});
  if(result.modelQuota){session.modelQuota=result.modelQuota;renderBudget(session);}
  if(!['done','waiting','failed'].includes(result.state))throw Error('INVALID_AGENT_RESPONSE');
  const turn=renderAgentTurn(result);
  agentReply(turn,agentSummary(result));
  agentThread=agentThreadFrom(result);
  if(agentThread)renderApproval(turn,result);
  scrollThread();
  return result;
}
async function resumeAgent(decision){
  if(!agentThread)return;
  const thread=agentThread;
  const path=decision==='approve'?'/api/muse/approve':'/api/muse/deny';
  const verb=decision==='approve'?'APPROVE ':'DENY ';
  const result=await request(path,{threadId:thread.threadId,approvalId:thread.approvalId,confirmation:verb+thread.approvalId});
  const turn=renderAgentTurn(result);
  agentReply(turn,agentSummary(result));
  agentThread=agentThreadFrom(result);
  if(agentThread)renderApproval(turn,result);
  scrollThread();
}

// ==========================================================================
// The account lifecycle.
// ==========================================================================
function signedInView(){
  $('account-gate').hidden=true;
  $('workspace').hidden=false;
  $('sign-out').hidden=false;
  $('account-state').textContent=session.account.displayName+' · '+session.account.email;
  $('display-name').value=session.account.displayName;
  $('theme').value=session.account.theme;
  $('accent').value=session.account.accent;
 applyAppearance(session.account.theme,session.account.accent);
 renderGreeting();
 show('chat-status','Give the agent an outcome. It shows the plan and the evidence before anything runs.');
 showStage('chats');
}
function signedOutView(){
 $('account-gate').hidden=false;
 $('workspace').hidden=true;
 $('sign-out').hidden=true;
 $('account-state').textContent='Not signed in';
 clearReview();
 agentThread=null;
 attachedNote=null;
 renderAttachments();
 $('chat-log').replaceChildren();
 renderGreeting();
 show('chat-status','Sign in to give the agent a goal.');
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
   await loadThreads();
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

// ==========================================================================
// The composer.
// "Agent" gives the agent a goal and shows the plan and the evidence.
// "Ask" asks the local model a question and shows only its words.
// ==========================================================================
$('chat-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if(busy||!session?.authenticated)return;
 const typed=$('objective').value.trim();
 if(!typed)return;
 // The note goes with the message: it is drawn in the person's turn and its
 // text is sent to the model, so the agent is never asked about a document
 // it was not given.
 const note=attachedNote;
 const outgoing=note?(typed+'\n\n[Attached note: '+note.title+']\n'+note.body):typed;
 // The agent reads a goal of at most two thousand characters. A message and
 // its note can be longer than that, and the message is refused rather than
 // quietly cut: a shortened note is not the note the person attached.
 if(outgoing.length>2000){
  show('chat-status','That message and its note are '+outgoing.length+' characters. This preview reads 2,000 at most: shorten the note or the message.');
  return;
 }
 busy=true;refresh();
 const turn=addTurn('user',typed);
 if(note)addDocCard(turn,note);
 turn.dataset.text=typed;
 $('objective').value='';
 attachedNote=null;
 renderAttachments();
 try{
  if(mode==='agent'){
   show('chat-status','The agent is planning the goal. Nothing outside the local tools is authorized.');
   await runAgentGoal(outgoing);
   show('chat-status','The agent ran the goal. Each verified output is shown with its evidence.');
  }else{
   show('chat-status','Generating a local response. No action authorized.');
   const result=await request('/api/chat',{message:outgoing});
   if(result.state!=='answered'||result.executed!==false||typeof result.reply!=='string')throw Error('INVALID_CHAT_RESPONSE');
   addTurn('agent',result.reply);
   chatTurns=[...chatTurns,{role:'user',text},{role:'assistant',text:result.reply}].slice(-4);
   if(result.modelQuota){session.modelQuota=result.modelQuota;renderBudget(session);}
   show('chat-status','Model-generated reply. No tool executed.');
  }
  scrollThread();
 }catch(error){show('chat-status','The message could not be answered: '+error.message);}
 finally{busy=false;refresh();}
});
$('chat-clear').addEventListener('click',()=>{
  if(busy)return;
  chatTurns=[];agentThread=null;
  $('chat-log').replaceChildren();
  show('chat-status','Thread cleared.');
  refresh();
});
$('mode-agent').addEventListener('click',()=>setMode('agent'));
$('mode-ask').addEventListener('click',()=>setMode('ask'));

// The approval buttons live inside the turn that asked for the decision, so
// they are bound where they are drawn rather than in one place on the page.
$('chat-log').addEventListener('click',async e=>{
  const button=e.target.closest('button');
  if(!button)return;
  const decision=button.id==='agent-approve'?'approve':(button.id==='agent-deny'?'deny':null);
  if(!decision||busy||!agentThread)return;
  busy=true;refresh();
  try{
   await resumeAgent(decision);
   show('chat-status',decision==='approve'?'The approval was accepted and the run continued.':'The refusal was accepted. The run stopped and nothing was claimed as done.');
  }catch(error){show('chat-status','The decision was not accepted: '+error.message);}
  finally{busy=false;refresh();}
});

// The attach menu offers the two things this preview really has: a saved
// note of the account's own, and an example goal.
$('attach-button').addEventListener('click',()=>{
  const menu=$('attach-menu');
  menu.hidden=!menu.hidden;
  $('attach-button').setAttribute('aria-expanded',String(!menu.hidden));
});
$('attach-example').addEventListener('click',()=>{
 $('objective').value=EXAMPLE_GOAL;
 $('attach-menu').hidden=true;
 $('attach-button').setAttribute('aria-expanded','false');
 show('attach-status','An example goal was loaded. Press send to give it to the agent.');
 $('objective').focus();
});
$('attach-note').addEventListener('click',async()=>{
 $('attach-menu').hidden=true;
 $('attach-button').setAttribute('aria-expanded','false');
 if(!session?.memoryEnabled){show('attach-status','Memory is not available in this preview.');return;}
 try{
  const result=await request('/api/memory/list',{});
  if(!result.records.length){show('attach-status','No saved note to attach yet. Save one in Memory first.');return;}
  const record=result.records[0];
  attachedNote={title:record.title,body:record.body};
  renderAttachments();
  show('attach-status','Attached the note “'+record.title+'”. It travels with the next message.');
 }catch(error){show('attach-status','Could not read the notes: '+error.message);}
});

// The thread drawer: the agent's own threads, read back from the server.
$('chats-toggle').addEventListener('click',async()=>{
  const drawer=$('thread-drawer');
  const open=drawer.hidden;
  drawer.hidden=!open;
  $('chats-toggle').setAttribute('aria-expanded',String(open));
  if(open)await loadThreads();
});
async function loadThreads(){
  if(!session?.museEnabled){show('thread-status','The agent is off in this preview.');return;}
  try{
   const result=await getJson('/api/muse/threads');
   threads=result.threads||[];
   const list=$('thread-list');
   list.replaceChildren();
   if(!threads.length){show('thread-status','No agent thread yet. Give the agent a goal and it appears here.');return;}
   for(const thread of threads){
    const item=document.createElement('button');
    item.type='button';
    item.className='thread-item';
    const title=document.createElement('strong');
    title.textContent=thread.objective.length>70?thread.objective.slice(0,70)+'…':thread.objective;
     const meta=document.createElement('span');
     const label=thread.verdict?(VERDICT_LABEL[thread.verdict]||thread.verdict):thread.status;
     meta.textContent=label+' · '+new Date(thread.updatedAt).toLocaleString();
    item.append(title,meta);
    item.addEventListener('click',async()=>{
     if(busy)return;
     busy=true;refresh();
     try{
      const loaded=await getJson('/api/muse/thread?id='+encodeURIComponent(thread.threadId));
      const turn=renderAgentTurn({thread:loaded.thread,evidence:loaded.thread?.evidence||[]});
       agentReply(turn,loaded.thread?.summary||loaded.thread?.outcome||'This thread has no outcome yet.');
      // A thread opened from the drawer can still be waiting for a decision.
      // The buttons are drawn only while that approval is still open.
      const approval=loaded.thread?.approval||null;
      if(approval&&approval.pending===true&&typeof approval.approvalId==='string'){
       agentThread={threadId:loaded.threadId,approvalId:approval.approvalId};
       renderApproval(turn,{question:approval.question,action:approval.action});
      }else{
       agentThread=null;
      }
      scrollThread();
      show('thread-status','Loaded a thread. Nothing was executed.');
     }catch(error){show('thread-status','Could not load the thread: '+error.message);}
     finally{busy=false;refresh();}
    });
    list.append(item);
   }
   show('thread-status',threads.length+' thread(s).');
  }catch(error){show('thread-status','Could not load the threads: '+error.message);}
}
$('new-thread').addEventListener('click',()=>{
  if(busy)return;
  agentThread=null;
  $('chat-log').replaceChildren();
  show('chat-status','A new thread. The earlier turns are still in the thread drawer.');
  refresh();
});
// The export is the conversation as it stands, written to a file on this
// machine. Nothing leaves the browser.
$('export-thread').addEventListener('click',()=>{
  const turns=[...$('chat-log').querySelectorAll('.turn')].map(turn=>({
   role:turn.classList.contains('user')?'person':'agent',
   text:turn.querySelector('.bubble')?.textContent??''
  }));
  const blob=new Blob([JSON.stringify({preview:true,exportedAt:new Date().toISOString(),turns},null,2)],{type:'application/json'});
  const url=URL.createObjectURL(blob);
  const link=document.createElement('a');
  link.href=url;
  link.download='eternyx-thread.json';
  link.click();
  URL.revokeObjectURL(url);
  show('chat-status','Exported '+turns.length+' turn(s) to eternyx-thread.json.');
});

$('plan-form').addEventListener('submit',async e=>{
  e.preventDefault();
  if(busy||!session?.planningEnabled)return;
  const objective=$('plan-objective').value.trim();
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

// ==========================================================================
// Memory, missions and the ledger.
// ==========================================================================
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
  // The page says it is ready. A person, or a test driving a browser, can
  // tell that the buttons are wired instead of guessing from the markup: the
  // marker only appears once the handlers are attached.
  document.documentElement.dataset.previewReady='1';
})();
