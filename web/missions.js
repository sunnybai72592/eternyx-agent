import {resolveAppearance,validTheme,validAccent} from './presentation.js';
const $=id=>document.getElementById(id),show=(id,v)=>{$(id).textContent=typeof v==='string'?v:JSON.stringify(v,null,2);};
let token=null,busy=false,enabled=false,view=null;
// The console reads records. It writes nothing and calls no model, so the
// screen never asks the operator to authorise anything and never claims more
// than the records carry.
function appearance(){const p=resolveAppearance($('theme').value,$('accent').value,matchMedia('(prefers-color-scheme: light)').matches);document.documentElement.dataset.theme=p.theme;document.documentElement.dataset.accent=p.accent;}
try{const t=localStorage.getItem('eternyx-theme'),a=localStorage.getItem('eternyx-accent');$('theme').value=validTheme(t)?t:'system';$('accent').value=validAccent(a)?a:'violet';}catch{}
for(const id of ['theme','accent'])$(id).addEventListener('change',()=>{appearance();try{localStorage.setItem('eternyx-'+id,$(id).value);}catch{}});
matchMedia('(prefers-color-scheme: light)').addEventListener('change',appearance);appearance();
const MICRO=1000000;
const money=micro=>micro===null||micro===undefined?'unknown':(micro/MICRO).toFixed(6)+' micro units';
function controls(){
 for(const id of ['mission-select','refresh-missions','question','ask','decision-select'])$(id).disabled=!token||busy||!enabled;
 $('ask').disabled=!token||busy||!enabled||!$('mission-select').value||!$('decision-select').value;
}
async function post(path,body){
 const encoded=JSON.stringify(body);
 if(new TextEncoder().encode(encoded).length>65536)throw Error('Request exceeds 64 KiB');
 const response=await fetch(path.startsWith('/')?path:'/api/mission/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Token':token},body:encoded});
 const value=await response.json();
 if(!response.ok)throw Error(value.error||'REQUEST_FAILED');
 return value;
}
function clearScreen(){
 view=null;
 show('promise','No mission selected.');
 show('progress','No mission selected.');
 show('cost','No mission selected.');
 show('outcome','No mission selected.');
 show('answer','No mission selected.');
 show('evidence','No mission selected.');
 show('facts','No mission selected.');
 show('re-engagement','No mission selected.');
 $('waiting').replaceChildren(Object.assign(document.createElement('li'),{textContent:'No mission selected.'}));
 $('unknowns').replaceChildren(Object.assign(document.createElement('li'),{textContent:'No mission selected.'}));
 $('decision-select').replaceChildren(Object.assign(document.createElement('option'),{value:'',textContent:'No decision selected'}));
}
function renderPromise(promise){
 if(!promise){show('promise','No expectation contract was stated for this mission, so there is no promise to show.');return;}
 show('promise',[promise.goal,promise.attempt,promise.done,promise.ask].filter(Boolean).join('\n\n')+'\n\nLimits: '+(promise.limits.length?promise.limits.join('; '):'none')+'\nClauses: '+promise.clauses+' · contract '+promise.contractHash);
}
function renderProgress(progress){
 show('progress',['Steps: '+progress.steps.done+' of '+progress.steps.max,'Tool calls: '+progress.toolCalls.done+' of '+progress.toolCalls.max,'Elapsed milliseconds: '+progress.elapsedMs.spent+' of '+progress.elapsedMs.max,'Still running: '+(progress.running?'yes':'no')].join('\n'));
}
function renderCost(cost){
 if(cost.known===false){show('cost','No cost record for this mission. The cost is unknown, not zero.');return;}
 show('cost',['Spent: '+money(cost.spentMicro),'Ceiling: '+money(cost.ceilingMicro),'Reserved: '+money(cost.reservedMicro),'Remaining: '+money(cost.remainingMicro),'Within ceiling: '+(cost.withinCeiling?'yes':'no'),'Ledger state: '+(cost.state??'unknown')].join('\n'));
}
function renderOutcome(outcome){
 show('outcome',['Outcome: '+outcome.kind,'Definitive: '+(outcome.definitive?'yes':'no'),'Promise checked: '+(outcome.promiseChecked?'yes':'no'),outcome.reason??''].filter(Boolean).join('\n'));
}
function renderDecisions(decisions){
 const select=$('decision-select'),previous=select.value;
 select.replaceChildren(Object.assign(document.createElement('option'),{value:'',textContent:'No decision selected'}));
 for(const decision of decisions){
  const option=document.createElement('option');
  option.value=decision.decisionId;
  option.textContent=decision.decisionId+' · '+(decision.action??decision.event??'decision');
  select.append(option);
 }
 if([...select.options].some(option=>option.value===previous))select.value=previous;
}
function renderUnknowns(unknowns){
 const list=$('unknowns');
 list.replaceChildren();
 if(!unknowns.length){list.append(Object.assign(document.createElement('li'),{textContent:'The console names no unknown for this mission.'}));return;}
 for(const unknown of unknowns)list.append(Object.assign(document.createElement('li'),{textContent:unknown}));
}
function renderReEngagement(reEngagement){
 if(!reEngagement){show('re-engagement','Nothing is waiting for a human about this mission, on the records this console was given.');return;}
 show('re-engagement',[reEngagement.mandateId+' \u00b7 '+(reEngagement.reasons&&reEngagement.reasons.length?reEngagement.reasons.join(', '):'no reason recorded'),reEngagement.ask&&reEngagement.ask.length?reEngagement.ask.join('\n'):'The record carries no ask.'].join('\n'));
}
function renderWaiting(report){
 const list=$('waiting');
 list.replaceChildren();
 if(!report||report.connected!==true){
  const reason=report&&report.unknowns&&report.unknowns.length?report.unknowns[0]:'No re-engagement record is connected to this console.';
  list.append(Object.assign(document.createElement('li'),{textContent:reason}));
  return;
 }
 if(!report.waiting.length){
  list.append(Object.assign(document.createElement('li'),{textContent:'No re-engagement is open.'}));
  return;
 }
 for(const item of report.waiting){
  list.append(Object.assign(document.createElement('li'),{textContent:item.mandateId+' \u00b7 '+(item.ask&&item.ask.length?item.ask.join(' '):'no ask recorded')}));
 }
}
async function loadWaiting(){
 try{
  renderWaiting(await post('/api/re-engagements',{}));
 }catch(error){
  renderWaiting({connected:false,unknowns:[error.message+'. The console refused rather than showing half an answer.']});
 }
}
function renderView(next){
 view=next;
 renderPromise(next.promise);
 renderProgress(next.progress);
 renderCost(next.cost);
 renderOutcome(next.outcome);
 renderDecisions(next.decisions);
 renderUnknowns(next.unknowns);
 renderReEngagement(next.reEngagement);
 show('evidence',['Audit chain valid: '+(next.evidence.chain.valid?'yes':'no'),'Chain entries: '+next.evidence.chain.entries,'Entries for this mission: '+next.evidence.chain.missionEntries,'Runtime state: '+next.evidence.runtime.state,'Contract state: '+(next.evidence.contract?next.evidence.contract.state:'none'),'Ledger state: '+(next.evidence.ledger?next.evidence.ledger.state:'none'),'Console hash: '+next.consoleHash,'Derived from: '+next.derivedFrom].join('\n'));
 show('facts',next.facts.map(fact=>fact.label+': '+fact.value+' · source '+fact.source+' · evidence '+fact.evidence).join('\n'));
}
async function refreshMissions(){
 const result=await post('/api/missions',{});
 const select=$('mission-select'),previous=select.value;
 select.replaceChildren(Object.assign(document.createElement('option'),{value:'',textContent:'Select a mission'}));
 for(const mission of result.missions){
  const option=document.createElement('option');
  option.value=mission;
  option.textContent=mission;
  select.append(option);
 }
 if(result.missions.includes(previous))select.value=previous;
 show('console-status',result.missions.length+' mission(s) in the local runtime records.');
 await loadWaiting();
 return result.missions;
}
async function loadMission(missionId){
 try{
  renderView(await post('view',{missionId}));
  show('console-status','Showing '+missionId+'. Everything below is read from the recorded state.');
 }catch(error){
  clearScreen();
  show('console-status',error.message+'. The console refused rather than showing half a mission.');
 }
}
async function ask(){
 const missionId=$('mission-select').value,decisionId=$('decision-select').value,question=$('question').value.trim();
 if(!missionId||!decisionId||!question)return;
 try{
  const answer=await post('ask',{missionId,decisionId,question});
  const lines=(answer.answer??[]).map(sentence=>{
   const kind=sentence.kind==='recorded'?'recorded':(sentence.kind==='derived'?'derived from the record':'unknown');
   const cites=(sentence.cites??[]).map(cite=>'entry '+(cite.seq??cite.hash??'?')).join(', ');
   return '['+kind+'] '+sentence.text+(cites?' (cites '+cites+')':'');
  });
  // A refusal is shown beside the answer, never instead of the record: the
  // cited sentences are what the chain holds, and the reasons are what it
  // cannot settle.
  const caveat=answer.answerable===false?['This answer is not settled by the record.','Refused kinds: '+(answer.refusedKinds.length?answer.refusedKinds.join(', '):'none'),'Reasons: '+(answer.reasons.length?answer.reasons.join('; '):'none')].join('\n'):'';
  show('answer',[caveat,lines.join('\n\n'),answer.grounds&&answer.grounds.length?'Grounds:\n'+answer.grounds.map(ground=>'entry '+ground.seq+' · '+ground.event).join('\n'):'',answer.unknowns&&answer.unknowns.length?'Not known: '+answer.unknowns.join('; '):''].filter(Boolean).join('\n\n'));
 }catch(error){
  show('answer',error.message+'. The console refused rather than answering.');
 }
}
$('refresh-missions').addEventListener('click',async()=>{
 if(busy||!token)return;busy=true;controls();
 try{await refreshMissions();}catch(error){show('console-status',error.message);}
 finally{busy=false;controls();}
});
$('mission-select').addEventListener('change',()=>{
 if(!$('mission-select').value){clearScreen();show('console-status','No mission selected.');return;}
 loadMission($('mission-select').value);
});
$('ask').addEventListener('click',ask);
try{
 const session=await(await fetch('/api/session')).json();
 token=session.token;
 enabled=session.missionsEnabled===true;
 if(!enabled){show('console-status','The mission console is not configured. Set the runtime, ledger, contract and audit chain paths and the audit chain key before launching the workspace.');}
 else{const missions=await refreshMissions();if(missions.length)await loadMission(missions[0]);else show('console-status','No missions in the local runtime records.');await loadWaiting();}
}catch{token=null;show('console-status','Local runtime unavailable.');}
controls();
