const $=id=>document.getElementById(id);
let token=null,pending=null,busy=false;
const show=(id,v)=>$(id).textContent=typeof v==='string'?v:JSON.stringify(v,null,2);
const refresh=()=>{
 $('review-button').disabled=!token||busy;
 $('confirmation').disabled=!pending||busy;
 $('execute').disabled=!pending||busy||!$('confirmation').checked;
 $('cancel').disabled=!pending||busy;
 for(const id of ['objective','tool','payload'])$(id).disabled=busy;
};
const status=v=>show('status',v);
async function request(path,body){
 const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Token':token},body:JSON.stringify(body)});
 const result=await r.json();if(!r.ok)throw Error(result.error||'REQUEST_FAILED');return result;
}
function clearReview(){pending=null;$('confirmation').checked=false;show('preview','No mission awaiting review.');refresh();}
function build(){
 const objective=$('objective').value.trim(),tool=$('tool').value,payload=$('payload').value;
 let input;
 if(tool==='math.sum'){
  const parts=payload.split(',').map(x=>x.trim());
  if(parts.length>1000||parts.some(x=>!/^[-+]?\d+$/.test(x)||!Number.isSafeInteger(Number(x))||Math.abs(Number(x))>1e9))throw Error('Enter up to 1,000 comma-separated integers, each within ±1 billion.');
  input={values:parts.map(Number)};
 }else input={text:payload};
 return {objective,tasks:[{id:'task-1',tool,input}]};
}
$('compose').addEventListener('submit',async e=>{
 e.preventDefault();if(busy||!token)return;busy=true;clearReview();refresh();show('output','Results will appear here.');
 try{pending=await request('/api/review',build());show('preview',pending.mission);status('Review ready. Explicit approval required.');}
 catch(e){status(e.message);}finally{busy=false;refresh();}
});
$('confirmation').addEventListener('change',refresh);
$('execute').addEventListener('click',async()=>{
 if(!pending||busy||!$('confirmation').checked)return;busy=true;refresh();
 try{const r=await request('/api/execute',{reviewId:pending.reviewId,reviewHash:pending.reviewHash,confirmation:'APPROVE '+pending.reviewHash});show('output',r.result);status('Mission completed. Receipts verified.');}
 catch(e){status(e.message);}finally{busy=false;clearReview();}
});
$('cancel').addEventListener('click',async()=>{
 if(!pending||busy)return;busy=true;refresh();
 try{await request('/api/cancel',{reviewId:pending.reviewId,reviewHash:pending.reviewHash});status('Review cancelled. No task executed.');}
 catch(e){status(e.message);}finally{busy=false;clearReview();}
});
$('tool').addEventListener('change',()=>{
 const sum=$('tool').value==='math.sum';show('payload-label',sum?'Comma-separated integers':'Text to analyze');$('payload').value=sum?'12, 25, 8':'Sample business notes';
});
for(const id of ['objective','tool','payload'])$(id).addEventListener('input',()=>{if(pending){clearReview();status('Inputs changed. Review again before execution.');}});
const media=matchMedia('(prefers-color-scheme: light)');
function theme(value){document.documentElement.dataset.theme=value==='system'?(media.matches?'light':'dark'):value;try{localStorage.setItem('eternyx-theme',value);}catch{}}
try{const saved=localStorage.getItem('eternyx-theme');if(['dark','light','system'].includes(saved))$('theme').value=saved;}catch{}
theme($('theme').value);$('theme').addEventListener('change',()=>theme($('theme').value));media.addEventListener('change',()=>{if($('theme').value==='system')theme('system');});
try{const r=await fetch('/api/session');if(!r.ok)throw Error();const s=await r.json();token=s.token;show('connection','Online');status('Local runtime ready.');}catch{show('connection','Offline');status('Local runtime unavailable. Restart npm run web.');}refresh();
