import {createHash,randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createOllamaTransport} from './ollama-transport.mjs';
import {installedDigest} from './local-model-acceptance.mjs';
import {createAgentAuthorizer} from './agent-authorization.mjs';
import {runVerifiedObjective} from './verified-objective.mjs';
import {runDigest} from './agent-loop.mjs';

// This module does not screen anything itself.
//
// It drives the agent loop, and the agent loop screens every tool result
// before a model sees it. The delegation is named so the boundary registry
// can check that the target is itself declared and screened.
export const MODEL_BOUNDARY = Object.freeze({
  id: 'local-reasoning-evaluation.agent-loop',
  kind: 'delegated screening',
  screening: 'delegated',
  delegates: 'agent-loop.tool-result',
  note: 'Screening is delegated to the agent loop boundary.'
});


export const reasoningSuite='eternyx-seeded-tool-reasoning-v1';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sum=values=>values.reduce((a,b)=>a+b,0);
const summary=values=>({count:values.length,sum:sum(values),min:Math.min(...values),max:Math.max(...values)});
const columns=rows=>({rowCount:rows.length,totals:rows[0].map((_,i)=>sum(rows.map(r=>r[i])))});
function casesFor(seed){
 const bytes=createHash('sha256').update(reasoningSuite+':'+seed).digest();
 const values=[bytes[0]+1,-bytes[1]-1,bytes[2],0];
 const table=[[values[0],values[1]],[values[2],0]];
 const wide=[[bytes[3],-bytes[4],bytes[5]+1],[-bytes[6],bytes[7],0],[bytes[8],bytes[9],-bytes[10]]];
 const c=columns(table),w=columns(wide);
 return [
  {id:'signed-sum',objective:'Sum '+JSON.stringify(values),expected:[{sum:sum(values)}]},
  {id:'summary',objective:'Summarize '+JSON.stringify(values),expected:[summary(values)]},
  {id:'columns',objective:'Total columns '+JSON.stringify(wide),expected:[w]},
  {id:'dependent-sum',objective:'Sum column totals '+JSON.stringify(table),expected:[c,{sum:sum(c.totals)}]},
  {id:'dependent-summary',objective:'Summarize column totals '+JSON.stringify(table),expected:[c,summary(c.totals)]},
  {id:'wide-dependent-summary',objective:'Summarize column totals '+JSON.stringify(wide),expected:[w,summary(w.totals)]}
 ];
}
const transportFailures=new Set(['MODEL_HTTP_ERROR','MODEL_TIMEOUT','MODEL_CONNECTION_ERROR','MODEL_RESPONSE_TOO_LARGE']);
const outcomes=new Set(['OBJECTIVE_EVIDENCE_MISMATCH','OBJECTIVE_ANSWER_MISMATCH','CALL_LIMIT_REACHED','STEP_LIMIT_REACHED','DUPLICATE_TOOL_CALL_ID','EMPTY_FINAL_ANSWER','INVALID_MODEL_RESPONSE','TOOL_ARGUMENT_LIMIT','INVALID_TOOL_ARGUMENTS','INVALID_TURN']);

// Only fixed synthetic fixtures; no arbitrary prompts or caller-supplied
// transport, network endpoint, authorizer, tool, ledger or evaluation oracle.
export async function evaluateLocalReasoning({enabled=false,offlineConfirmed=false,model,seed=randomBytes(16).toString('hex'),port=11434,timeoutMs=120000}={}){
 if(enabled!==true||offlineConfirmed!==true)throw Error('REASONING_EVALUATION_NOT_AUTHORIZED');
 if(typeof seed!=='string'||!/^[a-f0-9]{32}$/.test(seed))throw Error('INVALID_REASONING_SEED');
 const local=createOllamaTransport({enabled:true,model,port,timeoutMs});
 const modelDigest=await installedDigest(port,model),cases=casesFor(seed);
 const rows=[];
 for(const c of cases){
  let calls=0,invalid=null;
  const check=async()=>{
   try{if(await installedDigest(port,model)!==modelDigest)throw Error('MODEL_DIGEST_CHANGED');}
   catch(e){invalid=e.message;throw e;}
  };
  const transport={async complete(request){
   await check();
   calls++;
   let turn;
   try{turn=await local.complete(request);}
   catch(e){if(transportFailures.has(e.message))invalid=e.message;throw e;}
   await check(); // no tool authorization on an unchecked model response
   return turn;
  }};
  const authorizer=createAgentAuthorizer(),start=performance.now();
  const run=await runVerifiedObjective(c.objective,{transport,authorizer,maxSteps:c.expected.length+1,maxTokens:512});
  if(invalid)throw Error(invalid);
  await check();
  const exact=isDeepStrictEqual(run.receipts.map(x=>x.output),c.expected);
  const expectedFinal=c.expected.length===1?c.expected[0]:{columns:c.expected[0],aggregate:c.expected[1]};
  const passed=run.status==='completed'&&run.objectiveVerified===true&&exact&&run.final===JSON.stringify(expectedFinal)&&authorizer.stats().grants===c.expected.length;
  rows.push({
   id:c.id,category:c.expected.length===1?'single-step':'dependent',outcome:passed?'pass':outcomes.has(run.reason)?run.reason:'EVIDENCE_CHECK_FAILED',
   elapsedMs:Math.round(performance.now()-start),modelCalls:calls,grants:authorizer.stats().grants,verifiedReceipts:run.receipts.length,
   refusals:run.refusals.length,expectedReceipts:c.expected.length,runDigest:runDigest(run)
  });
 }
 const passed=rows.filter(x=>x.outcome==='pass').length;
 const category=name=>{const selected=rows.filter(x=>x.category===name);return {passed:selected.filter(x=>x.outcome==='pass').length,total:selected.length};};
 const report={suite:reasoningSuite,seed,caseDigest:hash(cases),model,modelDigest,transport:'ipv4-loopback',operatorConfirmedOffline:true,total:rows.length,passed,allPassed:passed===rows.length,singleStep:category('single-step'),dependent:category('dependent'),modelCalls:rows.reduce((n,x)=>n+x.modelCalls,0),rows};
 return {...report,reportDigest:hash(report)};
}
