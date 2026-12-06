const byId=id=>document.getElementById(id);
const panel=byId('release-detective');
const form=byId('release-detective-form'), consent=byId('release-consent'), button=byId('release-run');
const inputs=['release-repo','release-base','release-head'].map(byId);
const report=byId('release-report'), sources=byId('release-sources'), status=byId('release-status');
let token,busy=false;
const refresh=()=>{button.disabled=!token||busy||!consent.checked;};
for(const input of inputs)input.addEventListener('input',()=>{
 consent.checked=false;report.hidden=true;status.textContent='';refresh();
});
consent.addEventListener('change',refresh);
form.addEventListener('submit',async event=>{
 event.preventDefault();
 if(!token||busy||!consent.checked||!form.reportValidity())return;
 const [repo,base,head]=inputs.map(input=>input.value.trim());
 busy=true;consent.checked=false;consent.disabled=true;
 for(const input of inputs)input.disabled=true;
 report.hidden=true;sources.replaceChildren();status.textContent='Reading GitHub evidence…';refresh();
 try{
  const result=await fetch('/api/release-detective',{method:'POST',
   headers:{'Content-Type':'application/json','X-Eternyx-Token':token},
   body:JSON.stringify({repo,base,head,consent:true})});
  if(!result.ok)throw Error('The request failed. Check the repository and full commit IDs, then try again.');
  const data=await result.json();
  byId('release-summary').textContent=data.summary;
  for(const url of new Set(data.sources)){
   const parsed=new URL(url);
   if(!['https://github.com','https://api.github.com'].includes(parsed.origin))continue;
   const li=document.createElement('li'),link=document.createElement('a');
   link.href=parsed.href;link.textContent=parsed.pathname;li.append(link);sources.append(li);
  }
  report.hidden=false;
  status.textContent=data.partial?'Report ready. Some evidence was unavailable or limited.':'Report ready. A missing deployment record does not mean nothing deployed.';
 }catch(e){status.textContent=e.message;}
 finally{
  busy=false;consent.disabled=false;for(const input of inputs)input.disabled=false;refresh();
 }
});
try{
 const response=await fetch('/api/session');
 if(response.ok){
  const session=await response.json();
  if(session.releaseDetectiveEnabled===true){token=session.token;panel.hidden=false;if(session.releasePrivateEnabled===true)byId('release-access').textContent='Public repositories and one configured private repository. The browser does not receive your GitHub token.';refresh();}
 }
}catch{/* default to hidden when the local server is unavailable */}
