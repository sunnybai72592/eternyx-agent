import {randomUUID} from 'node:crypto';
import {createNativeDataflow,verifyDataflowResult} from './native-dataflow.mjs';

export const operatorScope=Object.freeze({actor:'operator',tenant:'local-dataflow'});
const failure=code=>{throw new Error(code);};
// The operator sees ASCII-only JSON, including escaped bidi/control characters.
export function terminalJson(value){
 return JSON.stringify(value,null,2).replace(/[^\x20-\x7e\n]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
}

export async function runDataflowOperator({plan,review,mode='locked'}={}){
 if(mode!=='local-rehearsal'||typeof review!=='function')failure('OPERATOR_LOCKED');
 const engine=createNativeDataflow({mode,scope:operatorScope});
 try{
  const record=engine.prepare(operatorScope,{eventId:randomUUID(),plan});
  const command='APPROVE '+record.reviewHash;
  const answer=await review(terminalJson(record.manifest),command);
  if(answer!==command){
   engine.cancel(operatorScope,record.id);
   return {state:'cancelled',record:null};
  }
  const done=await engine.execute(operatorScope,{id:record.id,reviewHash:record.reviewHash,confirmation:answer});
  if(done.state!=='completed')return {state:done.state,record:null};
  if(!engine.verify(operatorScope,record.id,done.result))failure('OPERATOR_VERIFICATION_FAILED');
  return {state:'completed',record:{manifest:done.manifest,reviewHash:done.reviewHash,result:done.result}};
 }finally{engine.close();}
}

export function verifyOperatorRecord(record){
 if(!record||Object.getPrototypeOf(record)!==Object.prototype||Object.keys(record).length!==3||
 !Object.hasOwn(record,'manifest')||!Object.hasOwn(record,'reviewHash')||!Object.hasOwn(record,'result')||
 typeof record.reviewHash!=='string'||record.reviewHash!==record.result?.reviewHash||
 !verifyDataflowResult(record.manifest,record.result,operatorScope))failure('OPERATOR_INVALID_RECORD');
 return {consistent:true,taskCount:record.result.tasks.length,reviewHash:record.reviewHash,resultHash:record.result.resultHash,
  assurance:'internal-consistency-only',authenticityVerified:false,executionProven:false};
}
