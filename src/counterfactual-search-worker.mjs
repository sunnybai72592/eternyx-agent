import {parentPort,workerData,threadId} from 'node:worker_threads';
// Fixed trusted worker. Independent recursive inclusion/exclusion traversal;
// no import of the original bitmask enumeration or decision solver.
const {problem:p,shard}=workerData;
const options=p.baseline.options,n=options.length;
const worlds=[{budget:p.baseline.budget,overrides:[]},...p.scenarios];
const index=new Map(options.map((o,i)=>[o.id,i]));
const costs=worlds.map(w=>options.map(o=>w.overrides.find(x=>x.id===o.id)?.cost??o.cost));
const values=worlds.map(w=>options.map(o=>w.overrides.find(x=>x.id===o.id)?.value??o.value));
const requirements=options.map(o=>o.dependsOn.map(id=>index.get(id)));
const conflicts=p.baseline.conflicts.map(pair=>pair.map(id=>index.get(id)));
const chosen=Array(n).fill(false),totals=worlds.map(()=>0),scores=worlds.map(()=>0);
const perWorld=worlds.map(()=>({count:0,best:null})),common=[];
let visited=0;
function better(a,b){return !b||a.value>b.value||(a.value===b.value&&(a.cost<b.cost||(a.cost===b.cost&&a.mask<b.mask)));}
function leaf(mask){
 visited++;
 if(options.some((o,i)=>(o.required&&!chosen[i])||(chosen[i]&&requirements[i].some(j=>!chosen[j])))||conflicts.some(([i,j])=>chosen[i]&&chosen[j]))return;
 let all=true;
 for(let w=0;w<worlds.length;w++){
  if(totals[w]>worlds[w].budget){all=false;continue;}
  const s=perWorld[w],candidate={mask,cost:totals[w],value:scores[w]};
  s.count++;if(better(candidate,s.best))s.best=candidate;
 }
 if(all)common.push({mask,costs:[...totals],values:[...scores]});
}
function branch(i,include,mask){
 chosen[i]=include;
 if(include)for(let w=0;w<worlds.length;w++){totals[w]+=costs[w][i];scores[w]+=values[w][i];}
 walk(i+1,include?mask+2**i:mask);
 if(include)for(let w=0;w<worlds.length;w++){totals[w]-=costs[w][i];scores[w]-=values[w][i];}
 chosen[i]=false;
}
function walk(i,mask){
 if(i===n){leaf(mask);return;}
 branch(i,false,mask);branch(i,true,mask);
}
branch(0,shard===1,0);
parentPort.postMessage({shard,threadId,visited,perWorld,common});
