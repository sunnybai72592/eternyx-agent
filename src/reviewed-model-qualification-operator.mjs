import {qualifyReviewedModel} from './reviewed-model-qualification.mjs';
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
export function validateQualificationReport(r){
 if(!exact(r,['schema','model','modelDigest','rows','passed','authenticityVerified'])||r.schema!=='eternyx-reviewed-model-qualification-v1'||typeof r.model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}:[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(r.model)||/cloud|remote/i.test(r.model)||typeof r.modelDigest!=='string'||!/^[a-f0-9]{64}$/.test(r.modelDigest)||r.authenticityVerified!==false||typeof r.passed!=='boolean'||!Array.isArray(r.rows)||r.rows.length<1||r.rows.length>3)throw Error('INVALID_REPORT');
 for(const [i,row] of r.rows.entries()){
  if(!exact(row,['index','passed','executed'])||row.index!==i||typeof row.passed!=='boolean'||typeof row.executed!=='boolean'||(i===2&&row.executed)||(i<2&&row.passed&&!row.executed)||(!row.passed&&i!==r.rows.length-1))throw Error('INVALID_REPORT_ROW');
 }
 if(r.passed!==(r.rows.length===3&&r.rows.every(x=>x.passed))||(!r.passed&&r.rows.at(-1).passed))throw Error('INVALID_REPORT_OUTCOME');
 return structuredClone(r);
}
export async function runQualificationCli(args,{env=process.env,qualify=qualifyReviewedModel,write=console.log,error=console.error}={}){
 if(args.length===1&&args[0]==='--help'){write('Usage: node src/reviewed-model-qualification-cli.mjs --confirm-offline <installed-model:tag>');return 0}
 if(args.length!==2||args[0]!=='--confirm-offline'||env.ETERNYX_LOCAL_MODEL!=='1'){error('QUALIFICATION_NOT_AUTHORIZED');return 2}
 try{
  const r=validateQualificationReport(await qualify({enabled:true,offlineConfirmed:true,model:args[1]}));
  if(r.model!==args[1])throw Error('MODEL_MISMATCH');
  write(JSON.stringify(r));return r.passed?0:1;
 }catch{error('QUALIFICATION_FAILED');return 1}
}
