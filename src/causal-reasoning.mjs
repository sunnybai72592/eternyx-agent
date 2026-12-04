import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const token=v=>typeof v==='string'&&/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v);
const int=(v,a,b)=>Number.isSafeInteger(v)&&!Object.is(v,-0)&&v>=a&&v<=b;
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function normalize(input){
 if(!exact(input,['nodes','evidence','interventions','target'])||!Array.isArray(input.nodes)||input.nodes.length<1||input.nodes.length>12||!token(input.target))deny('CAUSAL_INVALID_MODEL');
 const nodes=[],ids=new Set();
 for(const n of input.nodes){
  if(!n||!token(n.id)||ids.has(n.id))deny('CAUSAL_INVALID_NODE');
  ids.add(n.id);
  if(n.kind==='root'){
   if(!exact(n,['id','kind','probabilityTrueBps'])||!int(n.probabilityTrueBps,0,10000))deny('CAUSAL_INVALID_ROOT');
   nodes.push({id:n.id,kind:'root',probabilityTrueBps:n.probabilityTrueBps});
  }else if(n.kind==='mechanism'){
   if(!exact(n,['id','kind','parents','table'])||!Array.isArray(n.parents)||n.parents.length<1||n.parents.length>4||!Array.from(n.parents).every(token)||new Set(n.parents).size!==n.parents.length||!Array.isArray(n.table)||n.table.length!==2**n.parents.length||!Array.from(n.table).every(x=>typeof x==='boolean'))deny('CAUSAL_INVALID_MECHANISM');
   nodes.push({id:n.id,kind:'mechanism',parents:[...n.parents],table:[...n.table]});
  }else deny('CAUSAL_INVALID_NODE');
 }
 nodes.sort((a,b)=>cmp(a.id,b.id));
 const by=new Map(nodes.map(n=>[n.id,n])),active=new Set(),done=new Set(),order=[];
 function visit(id){
  if(active.has(id))deny('CAUSAL_CYCLE');
  if(done.has(id))return;
  if(!by.has(id))deny('CAUSAL_UNKNOWN_PARENT');
  active.add(id);const n=by.get(id);
  if(n.kind==='mechanism')for(const p of n.parents)visit(p);
  active.delete(id);done.add(id);order.push(n);
 }
 for(const n of nodes)visit(n.id);
 const roots=nodes.filter(n=>n.kind==='root');
 if(roots.length<1||roots.length>8||!ids.has(input.target))deny('CAUSAL_INVALID_BOUNDS');
 function assignments(items,min,max){
  if(!Array.isArray(items)||items.length<min||items.length>max)deny('CAUSAL_INVALID_ASSIGNMENTS');
  const seen=new Set(),out=[];
  for(const a of items){
   if(!exact(a,['id','value'])||!ids.has(a.id)||seen.has(a.id)||typeof a.value!=='boolean')deny('CAUSAL_INVALID_ASSIGNMENT');
   seen.add(a.id);out.push({id:a.id,value:a.value});
  }
  return out.sort((a,b)=>cmp(a.id,b.id));
 }
 return {model:{nodes,evidence:assignments(input.evidence,0,8),interventions:assignments(input.interventions,1,4),target:input.target},order,roots};
}
function ratio(n,d){
 if(d===0n)return null;
 let a=n<0n?-n:n,b=d;
 while(b!==0n){const r=a%b;a=b;b=r;}
 return {numerator:String(n/a),denominator:String(d/a)};
}
function evaluate(order,rootValues,interventions){
 const values=new Map();
 for(const n of order){
  if(interventions.has(n.id))values.set(n.id,interventions.get(n.id));
  else if(n.kind==='root')values.set(n.id,rootValues.get(n.id));
  else{
   const index=n.parents.reduce((v,p,i)=>v+(values.get(p)?2**i:0),0);
   values.set(n.id,n.table[index]);
  }
 }
 return values;
}
// Exact weighted enumeration of the same independent exogenous worlds
// before and after intervention. BigInt keeps all probabilities rational.
export function analyzeCausalModel(input){
 const {model,order,roots}=normalize(input),interventions=new Map(model.interventions.map(a=>[a.id,a.value]));
 const total=10000n**BigInt(roots.length),none=new Map();
 let weightSum=0n,evidenceWeight=0n,factualTrue=0n,intervenedTrue=0n,observedTrue=0n,counterfactualTrue=0n,positiveWorlds=0;
 for(let mask=0;mask<2**roots.length;mask++){
  const values=new Map();let weight=1n;
  for(let i=0;i<roots.length;i++){
   const r=roots[i],v=(mask&(1<<i))!==0;values.set(r.id,v);
   weight*=BigInt(v?r.probabilityTrueBps:10000-r.probabilityTrueBps);
  }
  weightSum+=weight;if(weight===0n)continue;positiveWorlds++;
  const factual=evaluate(order,values,none),altered=evaluate(order,values,interventions);
  const f=factual.get(model.target),a=altered.get(model.target);
  if(f)factualTrue+=weight;if(a)intervenedTrue+=weight;
  if(model.evidence.every(e=>factual.get(e.id)===e.value)){
   evidenceWeight+=weight;if(f)observedTrue+=weight;if(a)counterfactualTrue+=weight;
  }
 }
 if(weightSum!==total)deny('CAUSAL_WEIGHT_MISMATCH');
 return {schema:'eternyx-causal-model-v1',modelHash:hash(model),target:model.target,evidence:model.evidence,interventions:model.interventions,topologicalOrder:order.map(n=>n.id),rootWorlds:2**roots.length,positiveWorlds,evidenceProbability:ratio(evidenceWeight,total),factualProbability:ratio(factualTrue,total),observationalConditional:ratio(observedTrue,evidenceWeight),interventionalProbability:ratio(intervenedTrue,total),counterfactualConditional:ratio(counterfactualTrue,evidenceWeight),unconditionalEffect:ratio(intervenedTrue-factualTrue,total),conditionalEffect:ratio(counterfactualTrue-observedTrue,evidenceWeight),evidenceState:evidenceWeight===0n?'impossible_under_model':'possible_under_model',assumptions:{independentBinaryRoots:true,deterministicMechanisms:true,providedStructureOnly:true,causalityEstablishedFromData:false},modelUsed:false,externalActions:false};
}
export function verifyCausalReport(input,report){try{return isDeepStrictEqual(analyzeCausalModel(input),report);}catch{return false;}}
export function createCausalReview({mode='locked',scope,clock=Date.now}={}){
 if(mode!=='offline-review')deny('CAUSAL_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(token)||typeof clock!=='function')deny('CAUSAL_INVALID_SCOPE');
 const owner={actor:scope.actor,tenant:scope.tenant};let record=null,last=-1;
 const now=()=>{const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('CAUSAL_INVALID_CLOCK');last=t;return t;};
 const view=()=>structuredClone(record);
 function refresh(){if(record?.state==='awaiting_review'&&now()>=record.expiresAt)record.state='expired';}
 function prepare(input){
  if(record)deny('CAUSAL_ALREADY_USED');
  const {model}=normalize(input),t=now(),manifest={schema:'eternyx-causal-review-v1',scope:owner,model,externalActions:false};
  record={id:randomUUID(),manifest,reviewHash:hash(manifest),state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};return view();
 }
 function execute(req){
  refresh();if(record?.state!=='awaiting_review')deny('CAUSAL_INACTIVE');
  if(!exact(req,['id','reviewHash','confirmation'])||req.id!==record.id||req.reviewHash!==record.reviewHash||req.confirmation!=='APPROVE '+record.reviewHash)deny('CAUSAL_APPROVAL_REQUIRED');
  record.state='running';
  try{const body={schema:'eternyx-causal-receipt-v1',reviewHash:record.reviewHash,report:analyzeCausalModel(record.manifest.model)};
   record.result={...body,resultHash:hash(body)};record.state='completed';
  }catch{record.state='failed';record.result=null;}
  return view();
 }
 function cancel(){refresh();if(record?.state!=='awaiting_review')deny('CAUSAL_INACTIVE');record.state='cancelled';return view();}
 function verifyReceipt(receipt){
  if(record?.state!=='completed')return false;
  try{const body={schema:'eternyx-causal-receipt-v1',reviewHash:record.reviewHash,report:analyzeCausalModel(record.manifest.model)};return isDeepStrictEqual(receipt,{...body,resultHash:hash(body)});}catch{return false;}
 }
 return Object.freeze({prepare,execute,cancel,inspect(){refresh();return view();},verifyReceipt});
}
