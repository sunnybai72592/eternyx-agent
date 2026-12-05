const $=id=>document.getElementById(id);
const drawer=$('workspace-drawer'),settings=$('workspace-settings');
const pins=new Map([
 ['manual',['Manual mission','#manual']],['planner',['AI planner','#conversation']],
 ['memory',['Memory','#memory']],['receipts',['Receipts','#results']],
 ['engineering',['Engineering','/engineering']]
]);
const pinKey='eternyx-workspace-pins-v1', choice=$('workspace-pin-choice'),toggle=$('workspace-pin-toggle');
let pinned=[];
try{
 const raw=localStorage.getItem(pinKey);
 const saved=raw&&raw.length<=256?JSON.parse(raw):null;
 if(Array.isArray(saved))pinned=[...new Set(saved.filter(key=>pins.has(key)))];
}catch{}
function drawPins(){
 const root=$('workspace-pins');
 root.replaceChildren(...pinned.map(key=>{
  const [title,href]=pins.get(key),el=document.createElement('a');
  el.href=href;el.textContent=title;return el;
 }));
 if(!pinned.length)root.textContent='No pinned shortcuts yet.';
 toggle.textContent=pinned.includes(choice.value)?'Unpin':'Pin';
}
choice.addEventListener('change',()=>{drawPins();$('workspace-pin-status').textContent='Pins are saved only in this browser.';});
toggle.addEventListener('click',()=>{
 const key=choice.value;
 if(!pins.has(key))return;
 const removing=pinned.includes(key);
 const next=removing?pinned.filter(value=>value!==key):[...pinned,key];
 try{localStorage.setItem(pinKey,JSON.stringify(next));}catch{
  $('workspace-pin-status').textContent='Could not save. Browser storage is unavailable.';return;
 }
 pinned=next;drawPins();
 $('workspace-pin-status').textContent=(removing?'Unpinned ':'Pinned ')+pins.get(key)[0]+'.';
});
drawPins();

const search=$('workspace-settings-search'),groups=[...settings.querySelectorAll('[data-settings-group]')];
function filterSettings(){
 const query=search.value.trim().toLowerCase();
 let count=0;
 for(const group of groups){
  let visible=false;
  for(const button of group.querySelectorAll('[data-setting]')){
   const matches=(group.querySelector('h3').textContent+' '+button.textContent).toLowerCase().includes(query);
   button.hidden=!matches;visible||=matches;if(matches)count++;
  }
  group.hidden=!visible;
 }
 $('workspace-settings-status').textContent=query?(count?count+' setting(s) found.':'No settings match your search.'):'';
}
search.addEventListener('input',filterSettings);
function openSettings(){
 search.value='';filterSettings();settings.showModal();search.focus();
}
function focusTarget(id){
 const el=$(id);
 if(el.disabled){focusTarget(el.id==='retain-chat'?'conversation':'chat');return;}
 if(el.tabIndex<0&&!el.hasAttribute('tabindex'))el.tabIndex=-1;
 el.focus({preventScroll:true});
 el.scrollIntoView({block:'nearest'});
}
$('open-workspace-drawer').addEventListener('click',()=>drawer.showModal());
$('open-workspace-settings').addEventListener('click',openSettings);
$('drawer-open-settings').addEventListener('click',()=>{drawer.close();openSettings();});
$('drawer-write-message').addEventListener('click',()=>{drawer.close();location.hash='chat';focusTarget('chat-message');});
drawer.addEventListener('click',event=>{
 const link=event.target.closest('a');
 if(link)drawer.close();
});
settings.addEventListener('click',event=>{
 const button=event.target.closest('button[data-setting]');
 if(!button)return;
 settings.close();
 switch(button.dataset.setting){
  case 'appearance':$('personalization').parentElement.open=true;focusTarget('theme');break;
  case 'history':focusTarget('retain-chat');break;
  case 'memory':focusTarget('memory');break;
  case 'model':focusTarget('planner-tag');break;
  case 'approval':focusTarget('review');break;
 }
});
const desktop=matchMedia('(min-width:801px)');
desktop.addEventListener('change',event=>{
 if(!event.matches)return;
 if(drawer.open)drawer.close();
 if(settings.open)settings.close();
});
