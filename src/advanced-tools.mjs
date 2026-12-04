// Static deterministic tools. No filesystem, network, code evaluation or external actions.
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const integer=x=>Number.isSafeInteger(x)&&Math.abs(x)<=1e9;
export const denseIntegers=(v,min,max)=>Array.isArray(v)&&v.length>=min&&v.length<=max&&Array.from(v).every(integer);
const literal=(v,min,max)=>typeof v==='string'&&v.length>=min&&v.length<=max&&v.isWellFormed();
const sumBig=v=>v.reduce((a,x)=>a+BigInt(x),0n);
const matches=(v,expected)=>Number.isSafeInteger(v)&&BigInt(v)===expected;
function findCount(text,query){
 let count=0,at=0;
 while((at=text.indexOf(query,at))!==-1){count++;at+=query.length;}
 return count;
}
function verifyCount(text,query){
 let count=0;
 for(let i=0;i<=text.length-query.length;){
  if(text.slice(i,i+query.length)===query){count++;i+=query.length;}else i++;
 }
 return count;
}
function validTable(v){
 return exact(v,['rows'])&&Array.isArray(v.rows)&&v.rows.length>=1&&v.rows.length<=100&&Array.from(v.rows).every(r=>denseIntegers(r,1,20)&&r.length===v.rows[0].length);
}
export function advancedTools(){
 return [
  ['math.summary',{
   validate:v=>exact(v,['values'])&&denseIntegers(v.values,1,1000),
   run:({values})=>({count:values.length,sum:values.reduce((a,b)=>a+b,0),min:Math.min(...values),max:Math.max(...values)}),
   verify:({values},o)=>exact(o,['count','sum','min','max'])&&o.count===values.length&&matches(o.sum,sumBig(values))&&values.includes(o.min)&&values.includes(o.max)&&values.every(x=>x>=o.min&&x<=o.max)
  }],
  ['text.find',{
   validate:v=>exact(v,['text','query'])&&literal(v.text,0,20000)&&literal(v.query,1,256),
   run:({text,query})=>({count:findCount(text,query)}),
   verify:({text,query},o)=>exact(o,['count'])&&o.count===verifyCount(text,query)
  }],
  ['data.columnTotals',{
   validate:validTable,
   run:({rows})=>({rowCount:rows.length,totals:rows.reduce((totals,row)=>totals.map((n,i)=>n+row[i]),Array(rows[0].length).fill(0))}),
   verify:({rows},o)=>exact(o,['rowCount','totals'])&&o.rowCount===rows.length&&Array.isArray(o.totals)&&o.totals.length===rows[0].length&&Array.from(o.totals).every((n,i)=>matches(n,rows.reduce((a,r)=>a+BigInt(r[i]),0n)))
  }]
 ];
}
