const themes=['dark','light','graphite','system'],accents=['violet','blue','teal','amber','rose'];
export const validTheme=v=>themes.includes(v);
export const validAccent=v=>accents.includes(v);
export function resolveAppearance(theme,accent,light){
 const selected=validTheme(theme)?theme:'system';
 return {theme:selected==='system'?(light?'light':'dark'):selected,accent:validAccent(accent)?accent:'violet'};
}
export function taskSummary(task){
 return {title:task.id+' · '+task.tool,detail:['math.sum','math.summary'].includes(task.tool)?task.input.values.length+' integer(s) · inspect exact values below':task.tool==='data.columnTotals'?task.input.rows.length+' row(s) · inspect exact table below':task.tool==='text.find'?'Literal search · inspect exact text and query below':Array.from(task.input.text).length+' characters · inspect exact text below'};
}
export function receiptSummary(receipt){
 return {title:receipt.taskId+' · '+receipt.tool,detail:JSON.stringify(receipt.output,null,2),verified:receipt.status==='verified'};
}

// Presentation only: an ordered receipt list must match the reviewed task identities.
export function reportsAllVerified(mission,response){
 const tasks=mission?.tasks, result=response?.result, receipts=result?.receipts;
 return response?.state==='completed'&&result?.status==='completed'&&result?.objective===mission?.objective&&
  Array.isArray(tasks)&&tasks.length>0&&Array.isArray(receipts)&&receipts.length===tasks.length&&
  tasks.every((task,i)=>receipts[i]?.taskId===task.id&&receipts[i]?.tool===task.tool&&receipts[i]?.status==='verified');
}
