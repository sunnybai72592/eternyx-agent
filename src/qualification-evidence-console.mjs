import {qualifyReviewedModel} from './reviewed-model-qualification.mjs';
import {sealQualification,publishQualificationEvidence,verifyQualificationEvidence,parseQualificationEvidence} from './qualification-evidence.mjs';
import {readBoundedRecord} from './reviewed-evidence-operator.mjs';
export async function runQualificationConsole(args,{env=process.env,interactive=false,ask,write=console.log,error=console.error,qualify=qualifyReviewedModel,read=readBoundedRecord}={}){
 if(args.length===1&&args[0]==='--help'){write('Usage: qualify --confirm-offline MODEL [DEST.json] | verify FILE SHA256');return 0}
 try{
  if(args[0]==='verify'&&args.length===3){
   const v=verifyQualificationEvidence(parseQualificationEvidence(read(args[1])),args[2]);
   write(JSON.stringify(v));return v.passed?0:1;
  }
  if(args[0]!=='qualify'||args[1]!=='--confirm-offline'||![3,4].includes(args.length)||env.ETERNYX_LOCAL_MODEL!=='1'){error('QUALIFICATION_NOT_AUTHORIZED');return 2}
  const destination=args[3];
  if(destination!==undefined&&(interactive!==true||typeof ask!=='function'||typeof destination!=='string'||!destination.endsWith('.json')||destination.includes('\0'))){error('INTERACTIVE_EXPORT_REQUIRED');return 2}
  const evidence=sealQualification(await qualify({enabled:true,offlineConfirmed:true,model:args[2]}));
  if(evidence.report.model!==args[2])throw Error('MODEL_MISMATCH');
  write(JSON.stringify(evidence));
  if(destination===undefined)return evidence.report.passed?0:1;
  write(JSON.stringify({destination}));
  const command='EXPORT '+evidence.sha256;
  if(await ask(command)!==command)return 3;
  const result=publishQualificationEvidence({evidence,expectedHash:evidence.sha256,command,destination});
  write(JSON.stringify(result));return result.passed?0:1;
 }catch{error('QUALIFICATION_CONSOLE_FAILED');return 1}
}
