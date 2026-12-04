const themes=['dark','light','graphite','system'],accents=['violet','blue','teal','amber','rose'];
export const validTheme=v=>themes.includes(v);
export const validAccent=v=>accents.includes(v);
export function resolveAppearance(theme,accent,light){
 const selected=validTheme(theme)?theme:'system';
 return {theme:selected==='system'?(light?'light':'dark'):selected,accent:validAccent(accent)?accent:'violet'};
}
export function taskSummary(task){
 return {title:task.id+' · '+task.tool,detail:task.tool==='math.sum'?task.input.values.length+' integer(s) · inspect exact values below':Array.from(task.input.text).length+' characters · inspect exact text below'};
}
export function receiptSummary(receipt){
 return {title:receipt.taskId+' · '+receipt.tool,detail:JSON.stringify(receipt.output,null,2),verified:receipt.status==='verified'};
}
