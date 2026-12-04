import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const integer=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b&&!Object.is(v,-0);
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const LIMIT=1000000,WARMUP=3;
const rules=Object.freeze(['last','mean3','median3','trend']);
function normalize(p){
 if(!exact(p,['observations','validationStart'])||!Array.isArray(p.observations)||p.observations.length<12||p.observations.length>128||!integer(p.validationStart,8,p.observations.length-4))deny('HYPOTHESIS_INVALID_PROBLEM');
 const observations=Array.from(p.observations);
 if(!observations.every(v=>integer(v,-LIMIT,LIMIT)))deny('HYPOTHESIS_INVALID_OBSERVATION');
 return {observations,validationStart:p.validationStart};
}
const bounded=x=>Math.max(-LIMIT,Math.min(LIMIT,x));
function predict(rule,h){
 const a=h.at(-3),b=h.at(-2),c=h.at(-1);
 switch(rule){
  case 'last':return c;
  case 'mean3':return Math.round((a+b+c)/3)||0;
  case 'median3':return [a,b,c].sort((x,y)=>x-y)[1];
  case 'trend':return bounded(2*c-b);
  default:deny('HYPOTHESIS_UNKNOWN_RULE');
 }
}
// Every prediction uses only the prefix available before that observation.
// Validation is walk-forward: prior validation observations may inform later
// predictions, but validation scores never select the candidate.
function score(rule,obs,start,end){
 const evidence=[];
 for(let i=start;i<end;i++){
  const prediction=predict(rule,obs.slice(0,i)),actual=obs[i];
  evidence.push({index:i,prediction,actual,absoluteError:Math.abs(prediction-actual)});
 }
 return {rule,count:evidence.length,totalAbsoluteError:evidence.reduce((s,r)=>s+r.absoluteError,0),maxAbsoluteError:Math.max(...evidence.map(r=>r.absoluteError)),evidence};
}
function improves(candidate,baseline){
 return baseline.totalAbsoluteError>0&&candidate.totalAbsoluteError<baseline.totalAbsoluteError&&candidate.totalAbsoluteError*10<=baseline.totalAbsoluteError*9&&candidate.maxAbsoluteError<=baseline.maxAbsoluteError;
}
export function evaluateHypotheses(input){
 const p=normalize(input),obs=p.observations,split=p.validationStart;
 const calibration=rules.map(rule=>score(rule,obs,WARMUP,split));
 const base=calibration[0];
 const candidates=calibration.slice(1).filter(s=>improves(s,base)).sort((a,b)=>a.totalAbsoluteError-b.totalAbsoluteError||a.maxAbsoluteError-b.maxAbsoluteError||rules.indexOf(a.rule)-rules.indexOf(b.rule));
 const selected=candidates[0]?.rule??null;
 // Score only the baseline and the already selected candidate on validation.
 const validationBaseline=score('last',obs,split,obs.length);
 const validationCandidate=selected===null?null:score(selected,obs,split,obs.length);
 const eligible=validationCandidate!==null&&improves(validationCandidate,validationBaseline);
 const disposition=eligible?'candidate_for_manual_review':selected===null?'hold_no_calibration_improvement':'hold_validation_failed';
 return {schema:'eternyx-adaptive-hypothesis-v1',problemHash:hash(p),observationCount:obs.length,validationStart:split,calibration,selectedCandidate:selected,validation:{baseline:validationBaseline,candidate:validationCandidate},disposition,baselineNextPrediction:predict('last',obs),candidateNextPrediction:eligible?predict(selected,obs):null,policy:{minimumErrorReductionPercent:10,maximumErrorRegressionAllowed:false,selection:'calibration_only',validation:'walk_forward'},promoted:false,modelUsed:false,externalActions:false};
}
export function verifyHypothesisReport(input,report){
 try{return isDeepStrictEqual(evaluateHypotheses(input),report);}catch{return false;}
}
export function createHypothesisReview({mode='locked',scope,clock=Date.now}={}){
 if(mode!=='offline-review')deny('HYPOTHESIS_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||typeof clock!=='function')deny('HYPOTHESIS_INVALID_SCOPE');
 const owner={actor:scope.actor,tenant:scope.tenant};let record=null,last=-1;
 const now=()=>{const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('HYPOTHESIS_INVALID_CLOCK');last=t;return t;};
 const view=()=>structuredClone(record);
 function refresh(){if(record?.state==='awaiting_review'&&now()>=record.expiresAt)record.state='expired';}
 function prepare(input){
  if(record)deny('HYPOTHESIS_ALREADY_USED');
  const problem=normalize(input),t=now();
  const manifest={schema:'eternyx-hypothesis-review-v1',scope:owner,problem,externalActions:false};
  record={id:randomUUID(),manifest,reviewHash:hash(manifest),state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};return view();
 }
 function execute(req){
  refresh();
  if(record?.state!=='awaiting_review')deny('HYPOTHESIS_INACTIVE');
  if(!exact(req,['id','reviewHash','confirmation'])||req.id!==record.id||req.reviewHash!==record.reviewHash||req.confirmation!=='APPROVE '+record.reviewHash)deny('HYPOTHESIS_APPROVAL_REQUIRED');
  record.state='running';
  try{
   const report=evaluateHypotheses(record.manifest.problem);
   const body={schema:'eternyx-hypothesis-receipt-v1',reviewHash:record.reviewHash,report};
   record.result={...body,resultHash:hash(body)};record.state='completed';
  }catch{record.state='failed';record.result=null;}
  return view();
 }
 function cancel(){refresh();if(record?.state!=='awaiting_review')deny('HYPOTHESIS_INACTIVE');record.state='cancelled';return view();}
 function verifyReceipt(receipt){
  if(record?.state!=='completed')return false;
  try{const body={schema:'eternyx-hypothesis-receipt-v1',reviewHash:record.reviewHash,report:evaluateHypotheses(record.manifest.problem)};return isDeepStrictEqual(receipt,{...body,resultHash:hash(body)});}catch{return false;}
 }
 return Object.freeze({prepare,execute,cancel,inspect(){refresh();return view();},verifyReceipt,promote(){deny('HYPOTHESIS_PROMOTION_LOCKED');}});
}
