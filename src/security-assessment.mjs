import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=code=>{throw Error(code);};
const record=v=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>record(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const headerNames=['strict-transport-security','x-content-type-options','referrer-policy'];
const controlNames=['cspPresent','adminMfa','authorizationIsolationTested','secretsRedacted','restoreTested'];
const baseline='eternyx-offline-web-baseline-v1';
function validate(s){
 if(!exact(s,['assetId','transport','headers','controls'])||typeof s.assetId!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(s.assetId)||!['https','http','unknown'].includes(s.transport)||!record(s.headers)||!record(s.controls))deny('INVALID_SECURITY_SNAPSHOT');
 for(const [k,v] of Object.entries(s.headers)){
  if(!headerNames.includes(k)||!(v===null||(typeof v==='string'&&v.length<=256&&/^[\x20-\x7e]*$/.test(v))))deny('INVALID_HEADER_EVIDENCE');
 }
 for(const [k,v] of Object.entries(s.controls))if(!controlNames.includes(k)||typeof v!=='boolean')deny('INVALID_CONTROL_EVIDENCE');
 // Omitted = unknown; explicitly null header = observed absent.
 return {assetId:s.assetId,transport:s.transport,headers:Object.fromEntries(headerNames.filter(k=>Object.hasOwn(s.headers,k)).map(k=>[k,s.headers[k]])),controls:Object.fromEntries(controlNames.filter(k=>Object.hasOwn(s.controls,k)).map(k=>[k,s.controls[k]]))};
}
function hstsMeets(value){
 if(typeof value!=='string')return false;
 const parts=value.split(';').map(s=>s.trim()).filter(Boolean);
 const ages=parts.filter(s=>/^max-age(?:\s|=|$)/i.test(s));
 if(ages.length!==1)return false;
 const match=/^max-age\s*=\s*(\d{1,10})$/i.exec(ages[0]);
 return !!match&&Number(match[1])>=31536000;
}
function evaluate(s){
 const checks=[];
 function add(id,status,evidence,remediation,level='medium'){
  checks.push({id,status,severity:status==='gap'?level:null,evidence,remediation:status==='gap'?remediation:null});
 }
 function header(id,key,predicate,fix){
  if(!Object.hasOwn(s.headers,key))return add(id,'unknown','Header observation not supplied',fix);
  const value=s.headers[key];const ok=predicate(value);
  add(id,ok?'meets_baseline':'gap',value===null?'Reported absent':ok?'Reported value meets this limited policy':'Reported value fails this limited policy',fix);
 }
 function control(id,key,fix,level='medium'){
  if(!Object.hasOwn(s.controls,key))return add(id,'unknown','Control declaration not supplied',fix,level);
  add(id,s.controls[key]?'meets_baseline':'gap',s.controls[key]?'Operator reports control present or tested':'Operator reports control absent or untested',fix,level);
 }
 add('transport.https',s.transport==='unknown'?'unknown':s.transport==='https'?'meets_baseline':'gap','Reported transport: '+s.transport,'Require HTTPS and verify redirects and certificate configuration.','high');
 if(s.transport==='http')add('headers.hsts','not_applicable','Reported transport is HTTP; fix HTTPS first',null);
 else if(s.transport==='unknown')add('headers.hsts','unknown','HTTPS applicability not established',null);
 else header('headers.hsts','strict-transport-security',hstsMeets,'Review HTTPS readiness before setting HSTS; this baseline expects max-age of at least 31536000 seconds.');
 header('headers.nosniff','x-content-type-options',v=>typeof v==='string'&&v.trim().toLowerCase()==='nosniff','Set X-Content-Type-Options to nosniff and verify MIME types.');
 header('headers.referrer','referrer-policy',v=>typeof v==='string'&&['no-referrer','same-origin','strict-origin','strict-origin-when-cross-origin'].includes(v.trim().toLowerCase()),'Choose a restrictive Referrer-Policy appropriate to the application.');
 control('headers.csp-presence','cspPresent','Define and independently evaluate a Content Security Policy. Presence alone does not establish effectiveness.');
 control('identity.admin-mfa','adminMfa','Require MFA for administrative accounts and test recovery.','high');
 control('identity.isolation-test','authorizationIsolationTested','Test authorized and unauthorized cross-account access in a disposable environment.','high');
 control('logging.redaction','secretsRedacted','Review logging paths for credential and personal-data redaction.','high');
 control('recovery.restore-test','restoreTested','Run an authorized backup restore rehearsal without affecting live data.');
 const counts={meets_baseline:0,gap:0,unknown:0,not_applicable:0};
 for(const c of checks)counts[c.status]++;
 return {schema:'eternyx-offline-security-report-v1',baseline,assetId:s.assetId,evidenceHash:hash(s),scope:'supplied-evidence-only',networkUsed:false,configurationChanged:false,checks,counts,conclusion:counts.gap?'gaps_reported':counts.unknown?'incomplete_evidence':'no_gaps_in_checked_baseline',securityCertified:false};
}
// Trusted offline caller only. No model, network, scan, target resolution,
// credentials, file traversal or remediation execution.
export function createSecurityAssessment({mode='locked',snapshot,clock=Date.now}={}){
 if(mode!=='offline-review')deny('SECURITY_ASSESSMENT_LOCKED');
 if(typeof clock!=='function')deny('INVALID_CLOCK');
 const evidence=validate(structuredClone(snapshot));
 const reviewHash=hash({baseline,evidence});
 const now=()=>{const n=clock();if(!Number.isSafeInteger(n)||n<0||n>Number.MAX_SAFE_INTEGER-300000)deny('INVALID_CLOCK');return n;};
 const createdAt=now();let state='awaiting_review';
 function review(){return structuredClone({state,baseline,evidence,reviewHash,expiresAt:createdAt+300000});}
 function assess(confirmation){
  if(state!=='awaiting_review')deny('ASSESSMENT_INACTIVE');
  const t=now();
  if(t<createdAt||t>=createdAt+300000){state='expired';deny('ASSESSMENT_EXPIRED');}
  if(confirmation!=='APPROVE '+reviewHash)deny('ASSESSMENT_APPROVAL_REQUIRED');
  state='completed';return evaluate(evidence);
 }
 function cancel(){if(state!=='awaiting_review')deny('ASSESSMENT_INACTIVE');state='cancelled';}
 return Object.freeze({review,assess,cancel});
}
// Reproducibility check, not an independent attestation of supplied evidence.
export function verifySecurityReport(snapshot,report){
 try{return isDeepStrictEqual(evaluate(validate(structuredClone(snapshot))),report);}catch{return false;}
}
