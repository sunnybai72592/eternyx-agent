export function normalizeHistory(value){
 if(!Array.isArray(value))return [];
 return value.slice(-20).filter(m=>m&&typeof m==='object'&&['user','assistant'].includes(m.role)&&typeof m.text==='string'&&m.text.length<=2000&&m.text.trim()&&m.text.isWellFormed()).map(m=>({role:m.role,text:m.text}));
}
export function appendHistory(history,role,text){return normalizeHistory([...history,{role,text}]);}
