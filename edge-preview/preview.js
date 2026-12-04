import {resolveAppearance,validTheme,validAccent} from './presentation.js';
const theme=document.getElementById('theme'),accent=document.getElementById('accent'),media=matchMedia('(prefers-color-scheme: light)');
try{const t=localStorage.getItem('eternyx-theme'),a=localStorage.getItem('eternyx-accent');if(validTheme(t))theme.value=t;if(validAccent(a))accent.value=a;}catch{}
function apply(){const p=resolveAppearance(theme.value,accent.value,media.matches);document.documentElement.dataset.theme=p.theme;document.documentElement.dataset.accent=p.accent;try{localStorage.setItem('eternyx-theme',theme.value);localStorage.setItem('eternyx-accent',accent.value);}catch{}}
apply();theme.addEventListener('change',apply);accent.addEventListener('change',apply);media.addEventListener('change',()=>{if(theme.value==='system')apply();});
document.addEventListener('keydown',e=>{if(e.key==='Escape'){const menu=document.querySelector('.preferences');if(menu.open){menu.open=false;menu.querySelector('summary').focus();}}});
