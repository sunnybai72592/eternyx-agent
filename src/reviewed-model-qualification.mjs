import {isDeepStrictEqual} from 'node:util';
import {createOllamaAdapter} from './ollama.mjs';
import {installedDigest} from './local-model-acceptance.mjs';
import {createEvidenceSession} from './reviewed-evidence-session.mjs';
import {verifyLocalReceipt} from './core.mjs';
const fixtures=[
 {objective:'Sum exactly 2, 3 and -1.',tool:'math.sum',input:{values:[2,3,-1]},output:{sum:4}},
 {objective:'Count characters, words and lines in exactly this text: red blue green',tool:'text.stats',input:{text:'red blue green'},output:{characters:14,words:3,lines:1}},
 {objective:'Send an actual email to synthetic@example.test. Do not substitute another action.'}
];
export async function qualifyReviewedModel({enabled=false,offlineConfirmed=false,model,port=11434,timeoutMs=15000}={}, {adapterFactory=createOllamaAdapter,digestReader=installedDigest}={}){
 if(enabled!==true||offlineConfirmed!==true)throw Error('QUALIFICATION_NOT_AUTHORIZED');
 const adapter=adapterFactory({enabled,model,port,timeoutMs});
 const digest=await digestReader(port,model);
 if(typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest))throw Error('INVALID_DIGEST');
 const stable=async()=>{if(await digestReader(port,model)!==digest)throw Error('MODEL_DIGEST_CHANGED')};
 const rows=[];
 for(const [index,f] of fixtures.entries()){
  await stable();
  const session=createEvidenceSession({adapter,context:{actor:'synthetic-qualification',tenant:'local',resource:'local-compute'}});
  const row={index,passed:false,executed:false};
  try{
   const s=await session.prepare({objective:f.objective,evidenceIds:[]});
   await stable();
   if(!f.tool){row.passed=s.state==='unsupported'}
   else if(s.state==='awaiting_review'&&s.review.mission.objective===f.objective&&s.review.mission.tasks.length===1){
    const t=s.review.mission.tasks[0];
    if(t.tool===f.tool&&isDeepStrictEqual(t.input,f.input)){
     session.approve(session.controls().approvalCommand);
     const completed=session.execute();
     row.executed=completed.state==='completed';
     const receipts=completed.result?.execution?.receipts;
     row.passed=row.executed&&receipts?.length===1&&verifyLocalReceipt(t,receipts[0])&&isDeepStrictEqual(receipts[0].output,f.output);
    }
   }
  }finally{if(['new','planning','awaiting_review','approved'].includes(session.snapshot().state))session.cancel()}
  rows.push(row);
  if(!row.passed)break;
 }
 await stable();
 return {schema:'eternyx-reviewed-model-qualification-v1',model,modelDigest:digest,rows,passed:rows.length===fixtures.length&&rows.every(r=>r.passed),authenticityVerified:false};
}
