import {createEvidenceSession} from './reviewed-evidence-session.mjs';
// Trusted local operator. JSON output escapes terminal control characters.
const safe=v=>JSON.stringify(v).replace(/[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
export async function runReviewedTerminal({adapter,context,request,destination,ask,write,interactive,clock}){
 if(interactive!==true||typeof ask!=='function'||typeof write!=='function')return 2;
 const session=createEvidenceSession({adapter,context,clock});
 try{
  const review=await session.prepare(request);
  write(safe(review));
  if(review.state!=='awaiting_review')return 1;
  const command=session.controls().approvalCommand;
  if(await ask(command)!==command){session.cancel();return 3}
  session.approve(command);
  const completed=session.execute();
  write(safe(completed));
  if(completed.state!=='completed')return 1;
  if(destination===undefined)return 0;
  const publication=session.controls().exportCommand;
  // Show destination separately before asking for publication consent.
  write(safe({destination}));
  if(await ask(publication)!==publication)return 3;
  const exported=session.publish({destination,command:publication});
  write(safe({exportCount:exported.exportCount,lastExport:exported.lastExport}));
  return 0;
 }catch{write(safe({error:'MISSION_WORKFLOW_FAILED'}));return 1}
}
