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
// A receipt is only current while the inputs still describe the mission that
// produced it. Changed inputs leave the earlier receipts on screen, so they
// are labelled instead of being read as the result of the current inputs.
export function receiptFreshness(receiptKey,currentKey){
 if(!receiptKey)return {state:'none',text:'No execution receipts yet.'};
 if(receiptKey===currentKey)return {state:'current',text:'Receipts below belong to the mission that was approved for these inputs.'};
 return {state:'stale',text:'These receipts belong to an earlier mission. The inputs changed since they were produced, so they do not describe the current inputs.'};
}
// A saved rehearsal run is only current while it is the newest one. The
// newest run is identified by the server, not by a client-side timestamp.
export function demoRunFreshness(selectedId,latestId){
 if(!selectedId)return {state:'empty',text:'No run selected.'};
 if(!latestId)return {state:'unknown',text:'The newest run is not known yet. Refresh the saved jobs.'};
 if(selectedId===latestId)return {state:'latest',text:'Showing the latest rehearsal run.'};
 return {state:'earlier',text:'Earlier run selected. These receipts belong to an earlier run, not the latest one.'};
}
export function demoRunOptionLabel(jobId,state,latestId){
 const text=state+' · '+jobId;
 if(!latestId)return text;
 return jobId===latestId?text+' (latest run)':text+' (earlier run)';
}

// Presentation only: an ordered receipt list must match the reviewed task identities.
export function reportsAllVerified(mission,response){
 const tasks=mission?.tasks, result=response?.result, receipts=result?.receipts;
 return response?.state==='completed'&&result?.status==='completed'&&result?.objective===mission?.objective&&
  Array.isArray(tasks)&&tasks.length>0&&Array.isArray(receipts)&&receipts.length===tasks.length&&
  tasks.every((task,i)=>receipts[i]?.taskId===task.id&&receipts[i]?.tool===task.tool&&receipts[i]?.status==='verified');
}
