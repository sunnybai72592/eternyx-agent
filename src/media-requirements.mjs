import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {inspectMedia} from './media-inspection.mjs';
import {analyzeMedia} from './media-analysis.mjs';
const TTL=300000;
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,32}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const array=(v,min,max)=>Array.isArray(v)&&v.length>=min&&v.length<=max&&Array.from({length:v.length},(_,i)=>Object.hasOwn(v,i)).every(Boolean);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&!Object.is(v,-0)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const bps=(n,d)=>Math.floor(n*10000/d);
// Fixed metric names, units and ranges. No caller-defined property paths.
const definitions=[
 ['image.width','bmp24','pixels',1,512,a=>a.inspection.metrics.width],
 ['image.height','bmp24','pixels',1,512,a=>a.inspection.metrics.height],
 ['image.mean_luminance','bmp24','luminance',0,255,a=>a.analysis.contrast.mean],
 ['image.contrast_range','bmp24','luminance',0,255,a=>a.analysis.contrast.range],
 ['image.edge_mean','bmp24','luminance',0,255,a=>a.analysis.edges.meanAdjacentDifference],
 ['image.grayscale_bps','bmp24','basis_points',0,10000,a=>bps(a.analysis.grayscalePixels,a.inspection.metrics.pixels)],
 ['image.bright_bps','bmp24','basis_points',0,10000,a=>bps(a.inspection.metrics.brightPixels,a.inspection.metrics.pixels)],
 ['audio.duration_ms','wav16','milliseconds',0,10000,a=>a.inspection.metrics.durationMs],
 ['audio.sample_rate','wav16','hertz',8000,48000,a=>a.inspection.metrics.sampleRate],
 ['audio.channel_1_rms','wav16','pcm16_magnitude',0,32768,a=>a.inspection.metrics.channelStats[0].rms],
 ['audio.channel_2_rms','wav16','pcm16_magnitude',0,32768,a=>a.inspection.metrics.channelStats[1]?.rms??null],
 ['audio.channel_1_near_silent_bps','wav16','basis_points',0,10000,a=>bps(a.analysis.channels[0].nearSilent,a.inspection.metrics.frames)],
 ['audio.channel_1_clipped_bps','wav16','basis_points',0,10000,a=>bps(a.inspection.metrics.channelStats[0].clippedSamples,a.inspection.metrics.frames)],
 ['audio.stereo_difference','wav16','pcm16_magnitude',0,65535,a=>a.analysis.stereoMeanAbsoluteDifference]
];
const metrics=new Map(definitions.map(([id,format,unit,min,max,read])=>[id,{id,format,unit,min,max,read}]));
export function mediaRequirementCatalog(){return definitions.map(([id,format,unit,min,max])=>({id,format,unit,min,max}));}
const operators=new Set(['eq','ne','lt','lte','gt','gte']);
function testValue(v,op,t){return ({eq:()=>v===t,ne:()=>v!==t,lt:()=>v<t,lte:()=>v<=t,gt:()=>v>t,gte:()=>v>=t})[op]();}
function normalizeChecks(checks,groups,sources){
 if(!array(checks,1,16)||!array(groups,1,8))deny('MEDIA_REQUIREMENTS_LIMIT');
 const ids=new Set(),gids=new Set(),used=new Set();
 const normalized=checks.map(c=>{
  if(!exact(c,['id','sourceId','metric','operator','threshold','compareSourceId'])||!label(c.id)||ids.has(c.id)||!operators.has(c.operator))deny('MEDIA_REQUIREMENTS_CHECK');
  ids.add(c.id);
  const m=metrics.get(c.metric),source=sources.find(s=>s.id===c.sourceId);
  if(!m||!source||source.format!==m.format)deny('MEDIA_REQUIREMENTS_METRIC');
  const other=c.compareSourceId===null?null:sources.find(s=>s.id===c.compareSourceId);
  if(c.compareSourceId!==null&&(!other||other.id===source.id||other.format!==m.format))deny('MEDIA_REQUIREMENTS_COMPARISON');
  // Difference is signed left minus right, only the identical metric.
  const min=other?m.min-m.max:m.min,max=other?m.max-m.min:m.max;
  if(!integer(c.threshold,min,max))deny('MEDIA_REQUIREMENTS_THRESHOLD');
  return {id:c.id,sourceId:c.sourceId,metric:c.metric,operator:c.operator,threshold:c.threshold,compareSourceId:c.compareSourceId};
 }).sort((a,b)=>cmp(a.id,b.id));
 const normalizedGroups=groups.map(g=>{
  if(!exact(g,['id','mode','checkIds'])||!label(g.id)||gids.has(g.id)||!['all','any'].includes(g.mode)||!array(g.checkIds,1,16)||new Set(g.checkIds).size!==g.checkIds.length||!g.checkIds.every(id=>ids.has(id)))deny('MEDIA_REQUIREMENTS_GROUP');
  gids.add(g.id);for(const id of g.checkIds)used.add(id);
  return {id:g.id,mode:g.mode,checkIds:[...g.checkIds].sort(cmp)};
 }).sort((a,b)=>cmp(a.id,b.id));
 if(used.size!==ids.size)deny('MEDIA_REQUIREMENTS_UNGROUPED_CHECK');
 return {checks:normalized,groups:normalizedGroups};
}
function sourceMetadata(inputs){
 if(!array(inputs,1,3))deny('MEDIA_REQUIREMENTS_INPUTS');
 return inputs.map((input,i)=>{
  const a=inspectMedia(input);
  return {id:'media-'+(i+1),format:a.format,byteLength:a.byteLength,contentHash:a.contentHash};
 });
}
function logic(states,mode){
 if(mode==='all')return states.includes('fail')?'fail':states.includes('unknown')?'unknown':'pass';
 return states.includes('pass')?'pass':states.includes('unknown')?'unknown':'fail';
}
function compute(manifest,inputs){
 if(!exact(manifest,['schema','scope','eventId','sources','checks','groups','createdAt','expiresAt'])||manifest.schema!=='eternyx-media-requirements-review-v1'||!scopeOK(manifest.scope)||!label(manifest.eventId)||!integer(manifest.createdAt,0,Number.MAX_SAFE_INTEGER-TTL)||manifest.expiresAt!==manifest.createdAt+TTL)deny('MEDIA_REQUIREMENTS_MANIFEST');
 const sources=sourceMetadata(inputs);
 if(!same(sources,manifest.sources))deny('MEDIA_REQUIREMENTS_SOURCE_CHANGED');
 const normalized=normalizeChecks(manifest.checks,manifest.groups,sources);
 if(!same(normalized.checks,manifest.checks)||!same(normalized.groups,manifest.groups))deny('MEDIA_REQUIREMENTS_MANIFEST');
 const analyses=new Map(inputs.map((v,i)=>[sources[i].id,analyzeMedia(v)]));
 const checks=manifest.checks.map(c=>{
  const m=metrics.get(c.metric),left=m.read(analyses.get(c.sourceId)),right=c.compareSourceId===null?null:m.read(analyses.get(c.compareSourceId));
  const available=integer(left,m.min,m.max)&&(c.compareSourceId===null||integer(right,m.min,m.max));
  const observed=available?(c.compareSourceId===null?left:left-right):null;
  return {...c,unit:m.unit,left,right,observed,state:available?(testValue(observed,c.operator,c.threshold)?'pass':'fail'):'unknown'};
 });
 const by=new Map(checks.map(c=>[c.id,c.state]));
 const groups=manifest.groups.map(g=>({...g,state:logic(g.checkIds.map(id=>by.get(id)),g.mode)}));
 const counts={pass:checks.filter(c=>c.state==='pass').length,fail:checks.filter(c=>c.state==='fail').length,unknown:checks.filter(c=>c.state==='unknown').length};
 const body={schema:'eternyx-media-requirements-result-v1',reviewHash:hash(manifest),state:logic(groups.map(g=>g.state),'all'),checks,groups,counts,semanticUnderstanding:false,sourceAuthenticityVerified:false,externalActions:false};
 return {...body,resultHash:hash(body)};
}
export function verifyMediaRequirements({manifest,result,inputs,scope,expectedReviewHash}={}){
 try{return scopeOK(scope)&&same(scope,manifest.scope)&&digest(expectedReviewHash)&&hash(manifest)===expectedReviewHash&&same(compute(manifest,inputs),result);}
 catch{return false;}
}
export function createMediaRequirementsSession({mode='locked',scope,clock=Date.now}={}){
 if(mode!=='local-rehearsal')deny('MEDIA_REQUIREMENTS_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function')deny('MEDIA_REQUIREMENTS_CONFIG');
 const owner=structuredClone(scope);let record=null,inputs=null,last=-1,closed=false;
 function now(){if(closed)deny('MEDIA_REQUIREMENTS_CLOSED');const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<last)deny('MEDIA_REQUIREMENTS_CLOCK');last=t;return t;}
 function check(c){now();if(!same(c,owner))deny('MEDIA_REQUIREMENTS_SCOPE');}
 function expire(){if(record?.state==='awaiting_review'&&now()>=record.manifest.expiresAt){record.state='expired';inputs=null;}}
 const view=()=>structuredClone(record);
 function prepare(c,q){
  check(c);if(record)deny('MEDIA_REQUIREMENTS_CAPACITY');
  if(!exact(q,['eventId','inputs','checks','groups'])||!label(q.eventId)||!array(q.inputs,1,3))deny('MEDIA_REQUIREMENTS_REQUEST');
  // Validate encoded input sizes before cloning; base inspection validates format
  // and computes its metrics during preparation, but only digests are returned.
  const sources=sourceMetadata(q.inputs),normalized=normalizeChecks(q.checks,q.groups,sources);
  const candidate=structuredClone(q.inputs),createdAt=now();
  const manifest={schema:'eternyx-media-requirements-review-v1',scope:owner,eventId:q.eventId,sources,...normalized,createdAt,expiresAt:createdAt+TTL};
  inputs=candidate;record={state:'awaiting_review',manifest,reviewHash:hash(manifest),result:null};return view();
 }
 function execute(c,q){
  check(c);expire();if(record?.state!=='awaiting_review')deny('MEDIA_REQUIREMENTS_INACTIVE');
  if(!exact(q,['reviewHash','confirmation'])||q.reviewHash!==record.reviewHash||q.confirmation!=='APPROVE '+record.reviewHash)deny('MEDIA_REQUIREMENTS_APPROVAL');
  record.state='failed';
  try{
   const result=compute(record.manifest,inputs);
   if(now()>=record.manifest.expiresAt)deny('MEDIA_REQUIREMENTS_EXPIRED');
   record.result=result;record.state='completed';return view();
  }finally{inputs=null;}
 }
 function cancel(c){check(c);expire();if(record?.state!=='awaiting_review')deny('MEDIA_REQUIREMENTS_INACTIVE');record.state='cancelled';inputs=null;return view();}
 function close(){closed=true;inputs=null;record=null;}
 return Object.freeze({prepare,execute,cancel,inspect:c=>{check(c);expire();return view();},close});
}
