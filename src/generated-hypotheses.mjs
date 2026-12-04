import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const int=(v,a,b)=>Number.isSafeInteger(v)&&!Object.is(v,-0)&&v>=a&&v<=b;
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const LIMIT=1000000;
function normalize(p){
 if(!exact(p,['observations','fitEnd','validationStart'])||!Array.isArray(p.observations)||p.observations.length<20||p.observations.length>128||!int(p.fitEnd,8,p.observations.length-8)||!int(p.validationStart,p.fitEnd+4,p.observations.length-4))deny('GENERATION_INVALID_PROBLEM');
 const observations=Array.from(p.observations);
 if(!observations.every(v=>int(v,-LIMIT,LIMIT)))deny('GENERATION_INVALID_OBSERVATION');
 return {observations,fitEnd:p.fitEnd,validationStart:p.validationStart};
}
const round=x=>Math.round(x)||0;
const clip=x=>Math.max(-LIMIT,Math.min(LIMIT,x))||0;
const baseline=Object.freeze({lag:1,offset:0});
// Generate immutable lag/offset hypotheses from the fit prefix alone.
// Both zero-offset periodic hypotheses and fitted drift hypotheses are
// included; equivalent parameter tuples are deduplicated.
function generate(fit){
 const candidates=[],seen=new Set(['1:0']);
 function add(lag,offset){
  const key=lag+':'+offset;if(seen.has(key))return;
  seen.add(key);candidates.push({lag,offset});
 }
 for(let lag=1;lag<=6;lag++){
  const residuals=fit.slice(lag).map((v,i)=>v-fit[i]);
  const sorted=[...residuals].sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);
  const median=sorted.length%2?sorted[mid]:round((sorted[mid-1]+sorted[mid])/2);
  add(lag,0);
  add(lag,round(residuals.reduce((n,v)=>n+v,0)/residuals.length));
  add(lag,median);
 }
 return candidates;
}
function predict(rule,obs,i){return clip(obs[i-rule.lag]+rule.offset);}
function score(rule,obs,start,end){
 const evidence=[];
 for(let i=start;i<end;i++){
  const prediction=predict(rule,obs,i),actual=obs[i];
  evidence.push({index:i,prediction,actual,absoluteError:Math.abs(prediction-actual)});
 }
 return {rule:{...rule},count:evidence.length,totalAbsoluteError:evidence.reduce((n,e)=>n+e.absoluteError,0),maxAbsoluteError:Math.max(...evidence.map(e=>e.absoluteError)),evidence};
}
function improves(a,b){return b.totalAbsoluteError>0&&a.totalAbsoluteError<b.totalAbsoluteError&&a.totalAbsoluteError*10<=b.totalAbsoluteError*9&&a.maxAbsoluteError<=b.maxAbsoluteError;}
function rank(a,b){return a.totalAbsoluteError-b.totalAbsoluteError||a.maxAbsoluteError-b.maxAbsoluteError||a.rule.lag-b.rule.lag||Math.abs(a.rule.offset)-Math.abs(b.rule.offset)||a.rule.offset-b.rule.offset;}
export function generateHypotheses(input){
 const p=normalize(input),{observations:obs,fitEnd,validationStart}=p;
 const candidates=generate(obs.slice(0,fitEnd));
 const baselineCalibration=score(baseline,obs,fitEnd,validationStart);
 const calibration=candidates.map(c=>score(c,obs,fitEnd,validationStart));
 const selected=calibration.filter(c=>improves(c,baselineCalibration)).sort(rank)[0]?.rule??null;
 const baselineValidation=score(baseline,obs,validationStart,obs.length);
 const candidateValidation=selected===null?null:score(selected,obs,validationStart,obs.length);
 const eligible=candidateValidation!==null&&improves(candidateValidation,baselineValidation);
 return {schema:'eternyx-generated-hypotheses-v1',problemHash:hash(p),fitEnd,validationStart,observationCount:obs.length,fitHash:hash(obs.slice(0,fitEnd)),candidates,calibration:{baseline:baselineCalibration,candidates:calibration},selected,validation:{baseline:baselineValidation,candidate:candidateValidation},disposition:eligible?'candidate_for_manual_review':selected?'hold_validation_failed':'hold_no_calibration_improvement',baselineNextPrediction:predict(baseline,obs,obs.length),candidateNextPrediction:eligible?predict(selected,obs,obs.length):null,policy:{maximumLag:6,minimumErrorReductionPercent:10,maximumErrorRegressionAllowed:false,generation:'fit_prefix_only',selection:'calibration_only',validation:'walk_forward'},promoted:false,modelUsed:false,externalActions:false};
}
export function verifyGeneratedHypotheses(input,report){try{return isDeepStrictEqual(generateHypotheses(input),report);}catch{return false;}}
export function createGeneratedHypothesisReview({mode='locked',scope,clock=Date.now}={}){
 if(mode!=='offline-review')deny('GENERATION_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||typeof clock!=='function')deny('GENERATION_INVALID_SCOPE');
 const owner={actor:scope.actor,tenant:scope.tenant};let record=null,last=-1;
 const now=()=>{const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('GENERATION_INVALID_CLOCK');last=t;return t;};
 const view=()=>structuredClone(record);
 function refresh(){if(record?.state==='awaiting_review'&&now()>=record.expiresAt)record.state='expired';}
 function prepare(input){
  if(record)deny('GENERATION_ALREADY_USED');
  const problem=normalize(input),t=now(),manifest={schema:'eternyx-generation-review-v1',scope:owner,problem,externalActions:false};
  record={id:randomUUID(),manifest,reviewHash:hash(manifest),state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};return view();
 }
 function execute(req){
  refresh();if(record?.state!=='awaiting_review')deny('GENERATION_INACTIVE');
  if(!exact(req,['id','reviewHash','confirmation'])||req.id!==record.id||req.reviewHash!==record.reviewHash||req.confirmation!=='APPROVE '+record.reviewHash)deny('GENERATION_APPROVAL_REQUIRED');
  record.state='running';
  try{const body={schema:'eternyx-generation-receipt-v1',reviewHash:record.reviewHash,report:generateHypotheses(record.manifest.problem)};
   record.result={...body,resultHash:hash(body)};record.state='completed';
  }catch{record.state='failed';record.result=null;}
  return view();
 }
 function cancel(){refresh();if(record?.state!=='awaiting_review')deny('GENERATION_INACTIVE');record.state='cancelled';return view();}
 function verifyReceipt(receipt){
  if(record?.state!=='completed')return false;
  try{const body={schema:'eternyx-generation-receipt-v1',reviewHash:record.reviewHash,report:generateHypotheses(record.manifest.problem)};return isDeepStrictEqual(receipt,{...body,resultHash:hash(body)});}catch{return false;}
 }
 return Object.freeze({prepare,execute,cancel,inspect(){refresh();return view();},verifyReceipt,promote(){deny('GENERATION_PROMOTION_LOCKED');}});
}
