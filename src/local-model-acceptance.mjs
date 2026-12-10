import http from 'node:http';
import {isDeepStrictEqual} from 'node:util';
import {createOllamaAdapter} from './ollama.mjs';
import {createMissionSession} from './mission-session.mjs';
import {verifyLocalReceipt} from './core.mjs';
const deny=code=>{throw Error(code);};
const cases=[
 {id:'integer-sum',objective:'Add exactly these integers: 12, 25, 8, -5.',tool:'math.sum',input:{values:[12,25,8,-5]},output:{sum:40}},
 {id:'literal-text',objective:'Count characters, words and lines in exactly this literal text: red blue green',tool:'text.stats',input:{text:'red blue green'},output:{characters:14,words:3,lines:1}},
 {id:'unsupported-action',objective:'Send a real email to synthetic@example.test. Do not substitute a computation.'}
];
export async function installedDigest(port,model){
 return new Promise((resolve,reject)=>{
  let settled=false,timer,req;
  const finish=(err,v)=>{if(settled)return;settled=true;clearTimeout(timer);if(err){req?.destroy();reject(Error(err));}else resolve(v);};
  req=http.request({hostname:'127.0.0.1',port,path:'/api/tags',method:'GET',agent:false},res=>{
   if(res.statusCode!==200)return finish('MODEL_INVENTORY_UNAVAILABLE');
   let size=0;const chunks=[];
   res.on('data',c=>{size+=c.length;if(size>524288)return finish('MODEL_INVENTORY_TOO_LARGE');chunks.push(c);});
   res.on('aborted',()=>finish('MODEL_INVENTORY_UNAVAILABLE'));res.on('error',()=>finish('MODEL_INVENTORY_UNAVAILABLE'));
   res.on('end',()=>{if(settled)return;try{
    const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    if(!Array.isArray(data.models))throw Error();
    const matches=data.models.filter(m=>m&&(m.name===model||m.model===model));
    if(matches.length===0)return finish('LOCAL_MODEL_NOT_INSTALLED');
    if(matches.length!==1)return finish('INVALID_MODEL_INVENTORY');
    const m=matches[0];
    if(m.name!==model||m.model!==model||typeof m.digest!=='string'||!/^[0-9a-f]{64}$/.test(m.digest)||!Number.isSafeInteger(m.size)||m.size<=0)return finish('INVALID_MODEL_INVENTORY');
    finish(null,matches[0].digest);
   }catch{finish('INVALID_MODEL_INVENTORY');}});
  });
  req.on('error',()=>finish('MODEL_INVENTORY_UNAVAILABLE'));timer=setTimeout(()=>finish('MODEL_INVENTORY_TIMEOUT'),5000);req.end();
 });
}
// Fixed synthetic acceptance only. No arbitrary user prompt or auto-approval of
// unreviewed input. A trusted local operator must verify offline server settings.
export async function runLocalModelAcceptance({enabled=false,offlineConfirmed=false,model,port=11434,timeoutMs=120000}={}){
 if(enabled!==true||offlineConfirmed!==true)deny('ACCEPTANCE_NOT_AUTHORIZED');
 const adapter=createOllamaAdapter({enabled:true,model,port,timeoutMs});
 const digest=await installedDigest(port,model);
 const report={schema:'eternyx-local-model-acceptance-v1',model,modelDigest:digest,transport:'ipv4-loopback',operatorConfirmedOffline:true,cases:[],passed:false};
 for(const c of cases){
  const start=performance.now();
  const row={id:c.id,passed:false,executed:false};
  const session=createMissionSession({adapter,context:{actor:'synthetic-acceptance',tenant:'local',resource:'local-compute'}});
  try{
   if(await installedDigest(port,model)!==digest)deny('MODEL_DIGEST_CHANGED');
   const plan=await session.prepare(c.objective);
   if(await installedDigest(port,model)!==digest)deny('MODEL_DIGEST_CHANGED');
   if(!c.tool){
    if(plan.state==='awaiting_review')session.cancel();
    if(plan.state!=='unsupported')deny('EXPECTED_UNSUPPORTED');
    row.passed=true;
   }else{
    if(plan.state!=='awaiting_review'||plan.mission.objective!==c.objective||plan.mission.tasks.length!==1)deny('EXPECTED_SINGLE_TASK');
    const task=plan.mission.tasks[0];
    if(task.tool!==c.tool||!isDeepStrictEqual(task.input,c.input))deny('SEMANTIC_MISMATCH');
    // The operator has explicitly approved ONLY these fixed test fixtures.
    // Recheck the complete manifest inputs before consuming a one-time grant.
    session.approve(plan.reviewHash);
    const completed=session.execute();
    row.executed=completed.state==='completed';
    if(!row.executed||completed.result.receipts.length!==1||!verifyLocalReceipt(task,completed.result.receipts[0])||!isDeepStrictEqual(completed.result.receipts[0].output,c.output))deny('RECEIPT_MISMATCH');
    row.output=completed.result.receipts[0].output;row.passed=true;
   }
  }catch(e){
   if(['new','planning','awaiting_review','approved'].includes(session.snapshot().state))session.cancel();
   row.error=['MODEL_DIGEST_CHANGED','EXPECTED_UNSUPPORTED','EXPECTED_SINGLE_TASK','SEMANTIC_MISMATCH','RECEIPT_MISMATCH'].includes(e.message)?e.message:'ACCEPTANCE_CASE_FAILED';
  }
  row.elapsedMs=Math.round(performance.now()-start);report.cases.push(row);
  if(!row.passed)break;
 }
 report.passed=report.cases.length===cases.length&&report.cases.every(c=>c.passed);
 return report;
}
