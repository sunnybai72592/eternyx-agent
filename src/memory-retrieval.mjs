// Deterministic, read-only retrieval over the caller's already scoped store.
// No embeddings, provider, automatic context selection or persistent index.
const stop=new Set('a an and are as at be by for from in is it of on or that the this to was were with'.split(' '));
const deny=code=>{throw Error(code);};
const terms=s=>new Set((s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu)??[]).filter(x=>!stop.has(x)));
const compare=(a,b)=>b.score-a.score||(a.record.id<b.record.id?-1:a.record.id>b.record.id?1:0);
function corpus(memory,limit){
 if(!Number.isSafeInteger(limit)||limit<1||limit>20)deny('INVALID_MEMORY_QUERY');
 const rows=memory.list();
 if(rows.length>128)deny('MEMORY_CAPACITY');
 return rows.map(record=>{
  const title=terms(record.title),body=terms(record.body);
  return {record,title,body,all:new Set([...title,...body])};
 });
}
export function rankMemory(memory,query,limit=20){
 if(typeof query!=='string'||!query.isWellFormed()||query.includes('\0')||Buffer.byteLength(query,'utf8')>256)deny('INVALID_MEMORY_QUERY');
 const q=[...terms(query)];
 if(q.length<1||q.length>32)deny('INVALID_MEMORY_QUERY');
 const rows=corpus(memory,limit);
 // Scope-local rarity weighting; repeated terms cannot inflate a score.
 const weights=new Map(q.map(term=>[term,Math.floor(100*(rows.length+1)/(1+rows.filter(row=>row.all.has(term)).length))]));
 return rows.flatMap(({record,title,body})=>{
  const matchedTerms=q.filter(term=>title.has(term)||body.has(term));
  if(!matchedTerms.length)return [];
  const score=matchedTerms.reduce((sum,term)=>sum+weights.get(term)*(title.has(term)?3:1),0);
  return [{record,score,matchedTerms}];
 }).sort(compare).slice(0,limit);
}
export function relatedMemory(memory,id,revision,limit=10){
 if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)||!Number.isSafeInteger(revision)||revision<1)deny('INVALID_CONTEXT_REFERENCE');
 const rows=corpus(memory,limit),anchor=rows.find(row=>row.record.id===id&&row.record.revision===revision);
 if(!anchor)deny('CONTEXT_STALE');
 return rows.flatMap(({record,all})=>{
  if(record.id===id)return [];
  const shared=[...anchor.all].filter(term=>all.has(term)).sort();
  if(!shared.length)return [];
  // Dice coefficient scaled to integer basis points, not probability.
  const score=Math.floor(20000*shared.length/(anchor.all.size+all.size));
  return [{record,score,matchedTerms:shared.slice(0,16),sharedTermCount:shared.length}];
 }).sort(compare).slice(0,limit);
}
