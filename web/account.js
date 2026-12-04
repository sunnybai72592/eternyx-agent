const $=id=>document.getElementById(id);
let token=null,previewId=null,signedIn=false,busy=false;
const status=s=>$('account-status').textContent=s;
function update(){
 for(const id of ['email','password','submit'])$(id).disabled=!previewId||busy||signedIn;
 for(const id of ['verify','refresh','sign-out'])$(id).disabled=!previewId||busy||!signedIn;
 $('new-preview').disabled=!token||busy||!!previewId;
}
async function request(path,body){
 const r=await fetch('/api/account/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Eternyx-Token':token},body:JSON.stringify(body),cache:'no-store'});
 if(!r.ok)throw Error('ACCOUNT_REQUEST_DENIED');return r.json();
}
async function run(fn){if(busy)return;busy=true;update();try{await fn();}catch{status('Account request denied or unavailable. No execution unlocked.');}finally{busy=false;update();}}
async function open(){const r=await request('open',{});previewId=r.previewId;signedIn=false;status('Preview ready. Sign in using a dedicated test account.');}
$('sign-in').addEventListener('submit',e=>{e.preventDefault();if(!previewId||signedIn||busy)return;run(async()=>{
 const email=$('email').value,password=$('password').value;$('password').value='';
 const r=await request('sign-in',{previewId,email,password});signedIn=r.state==='signed_in';$('email').value='';status('Identity verified. Profile preview only.');
});});
for(const [id,path] of [['verify','status'],['refresh','refresh']])$(id).addEventListener('click',()=>run(async()=>{
 try{await request(path,{previewId});status('Identity verified. Execution remains locked.');}
 catch{previewId=null;signedIn=false;throw Error();}
}));
$('sign-out').addEventListener('click',()=>run(async()=>{
 const id=previewId;previewId=null;signedIn=false;
 const r=await request('sign-out',{previewId:id});status(r.remote==='accepted'?'Signed out locally; provider accepted logout.':'Signed out locally; remote logout not confirmed.');
}));
$('new-preview').addEventListener('click',()=>run(open));
try{const r=await fetch('/api/session',{cache:'no-store'});const s=await r.json();if(!r.ok||s.accountPreview!==true)throw Error();token=s.token;await run(open);}catch{status('Account preview unavailable.');}update();
