import {randomBytes} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {openObjectiveQueue} from './objective-queue.mjs';
import {openMemoryStore} from './memory.mjs';
import {openAuditChain} from './audit-chain.mjs';
import {openCostLedger} from './cost-ledger.mjs';
import {openDurableDataflow} from './durable-dataflow.mjs';
import {openDurableConnectorRegistry} from './durable-connector.mjs';
import {openLearningHistory} from './learning-history.mjs';
import {openOperatingCycles} from './operating-cycles.mjs';
import {openArtifactLedger} from './artifact-ledger.mjs';
import enterprise from '../examples/enterprise-snapshot.json' with {type:'json'};
import commerce from '../examples/commerce-snapshot.json' with {type:'json'};
import security from '../examples/security-snapshot.json' with {type:'json'};
const owner={actor:'owner',tenant:'local'};
const graph={objective:'Recovery reviewed sums',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},{id:'b',tool:'math.sum',input:{values:[10,20]},dependsOn:['a']}]};
const dataflowInput=(eventId='one')=>({eventId,plan:{objective:'Verified combined total',tasks:[
 {id:'a',kind:'literal',tool:'math.sum',input:{values:[10,20]}},
 {id:'b',kind:'literal',tool:'math.sum',input:{values:[12,3]}},
 {id:'total',kind:'derived',tool:'math.sum',refs:[{taskId:'a',field:'sum'},{taskId:'b',field:'sum'}]}
]}});
const connectorDefinition=()=>({id:'inventory',revision:'v1',scope:owner,fields:['stock','private'],operations:[{id:'read',fields:['stock'],resourceIds:['a']}],records:[{id:'a',values:{stock:7,private:'not returned'}},{id:'b',values:{stock:9,private:'not permitted'}}]});
const learningSeed={observations:Array.from({length:12},(_,i)=>i*3),validationStart:8};
const cycleScope={actor:'operator',tenant:'local',businessId:enterprise.businessId,sellerId:commerce.sellerId,assetId:security.assetId};
const cycleInput={snapshots:{enterprise,commerce,security},allocation:{budget:7,highCost:2,normalCost:1,highValue:10,normalValue:1,requireHigh:true}};
// Every adapter describes one durable store: how to open it, how to write a
// durable record, how to prove the record survived a crash, and which uncommitted
// change a crash must roll back.
//
// The torn write is deliberately a state change the store must never accept.
// The drill runs it inside an open transaction in a separate process that is
// killed without committing, so the only correct outcome is a rollback.
export const RECOVERY_STORES=Object.freeze([
 {
  name:'objective-queue',
  file:'queue.sqlite',
  options:{mode:'local-rehearsal'},
  open:(path,options)=>openObjectiveQueue(path,options),
  write:async store=>{
   const q=store.scope(owner),record=q.submit({eventId:'recovery',priority:1,graph});
   return {id:record.id};
  },
  verify:(store,expected)=>{
   const q=store.scope(owner),records=q.list();
   if(records.length!==1)throw Error('RECOVERY_OBJECTIVE_COUNT');
   const record=q.inspect(expected.id);
   if(!record||record.state!=='awaiting_review')throw Error('RECOVERY_OBJECTIVE_STATE');
   if(record.manifest.graph.tasks.length!==2)throw Error('RECOVERY_OBJECTIVE_GRAPH');
  },
  torn:{sql:"UPDATE objectives SET state='approved',updated_at=updated_at+1 WHERE event_id='recovery'",probe:"SELECT state FROM objectives WHERE event_id='recovery'"}
 },
 {
  name:'memory',
  file:'memory.sqlite',
  options:{},
  open:(path,options)=>openMemoryStore(path,options),
  write:async store=>{
   const entry=store.scope(owner).save({kind:'note',title:'Recovery note',body:'Durable across a crash'});
   return {title:entry.title,revision:entry.revision};
  },
  verify:(store,expected)=>{
   const entries=store.scope(owner).list();
   if(entries.length!==1)throw Error('RECOVERY_MEMORY_COUNT');
   if(entries[0].title!==expected.title||entries[0].revision!==expected.revision)throw Error('RECOVERY_MEMORY_ENTRY');
  },
  torn:{sql:"UPDATE memory SET title='tampered',revision=revision+1",probe:"SELECT title FROM memory"}
 },
 {
  name:'audit-chain',
  file:'audit.sqlite',
  options:{key:randomBytes(48)},
  open:(path,options)=>openAuditChain(path,options),
  write:async store=>{
   const entry=store.append(owner,'review.recorded',{objective:'Recovery'});
   return {seq:entry.seq,head:entry.entryHash};
  },
  verify:(store,expected)=>{
   const report=store.verify();
   if(!report.valid||report.entries!==1)throw Error('RECOVERY_AUDIT_CHAIN');
   if(store.head()!==expected.head)throw Error('RECOVERY_AUDIT_HEAD');
   if(store.entries(owner)[0].seq!==expected.seq)throw Error('RECOVERY_AUDIT_SEQ');
  },
  torn:{sql:"INSERT INTO audit_entries(seq,at,actor,tenant,event,payload,payload_hash,prev_hash,entry_hash,signature) VALUES(99,1,'owner','local','forged','{}','x','y','z','w')",probe:"SELECT count(*) FROM audit_entries"}
 },
 {
  name:'cost-ledger',
  file:'ledger.sqlite',
  options:{},
  open:(path,options)=>openCostLedger(path,options),
  write:async store=>{
   store.openMission(owner,'recovery',1000);
   store.reserve(owner,'recovery',400);
   return {missionId:'recovery'};
  },
  verify:(store,expected)=>{
   const state=store.state(owner,expected.missionId);
   if(!state||state.state!=='open')throw Error('RECOVERY_LEDGER_STATE');
   if(state.reservedMicro!==400||state.settledMicro!==0)throw Error('RECOVERY_LEDGER_AMOUNTS');
  },
  torn:{sql:"UPDATE missions SET settled_micro=999,state='settled' WHERE mission_id='recovery'",probe:"SELECT settled_micro FROM missions WHERE mission_id='recovery'"}
 },
 {
  name:'durable-dataflow',
  file:'dataflow.sqlite',
  options:{mode:'local-rehearsal',scope:owner},
  open:(path,options)=>openDurableDataflow(path,options),
  write:async store=>{
   store.prepare(dataflowInput());
   return {eventId:'one'};
  },
  verify:(store,expected)=>{
   const record=store.inspect(expected.eventId);
   if(!record||record.state!=='awaiting_review')throw Error('RECOVERY_DATAFLOW_STATE');
   if(record.manifest.dataflow.plan.tasks.length!==3)throw Error('RECOVERY_DATAFLOW_PLAN');
  },
  torn:{sql:"UPDATE dataflow_runs SET state='completed' WHERE event_id='one'",probe:"SELECT state FROM dataflow_runs WHERE event_id='one'"}
 },
 {
  name:'durable-connector',
  file:'connector.sqlite',
  options:{mode:'offline-rehearsal',scope:owner},
  open:(path,options)=>openDurableConnectorRegistry(path,options),
  write:async store=>{
   store.register(connectorDefinition());
   return {id:'inventory'};
  },
  verify:(store,expected)=>{
   const catalog=store.catalog();
   if(catalog.length!==1||catalog[0].id!==expected.id||catalog[0].state!=='available')throw Error('RECOVERY_CONNECTOR_CATALOG');
  },
  torn:{sql:"UPDATE connector_defs SET revoked=1 WHERE id='inventory'",probe:"SELECT revoked FROM connector_defs WHERE id='inventory'"}
 },
 {
  name:'learning-history',
  file:'learning.sqlite',
  options:{mode:'offline-review',scope:owner,seed:learningSeed},
  open:(path,options)=>openLearningHistory(path,options),
  write:async store=>{
   store.prepare('recovery');
   return {eventId:'recovery'};
  },
  verify:(store,expected)=>{
   const records=store.list();
   if(records.length!==1||records[0].state!=='awaiting_review')throw Error('RECOVERY_LEARNING_STATE');
   if(records[0].manifest.eventId!==expected.eventId)throw Error('RECOVERY_LEARNING_EVENT');
  },
  torn:{sql:"UPDATE learning_runs SET state='observed' WHERE event_id='recovery'",probe:"SELECT state FROM learning_runs WHERE event_id='recovery'"}
 },
 {
  name:'operating-cycles',
  file:'cycles.sqlite',
  options:{mode:'offline-review',scope:cycleScope},
  open:(path,options)=>openOperatingCycles(path,options),
  write:async store=>{
   store.submit({eventId:'recovery',input:cycleInput});
   return {eventId:'recovery'};
  },
  verify:(store,expected)=>{
   const records=store.list();
   if(records.length!==1||records[0].state!=='awaiting_review')throw Error('RECOVERY_CYCLE_STATE');
   if(records[0].manifest.eventId!==expected.eventId)throw Error('RECOVERY_CYCLE_EVENT');
  },
  torn:{sql:"UPDATE cycles SET state='completed' WHERE event_id='recovery'",probe:"SELECT state FROM cycles WHERE event_id='recovery'"}
 },
 {
  name:'artifact-ledger',
  file:'ledger.sqlite',
  options:{mode:'local-rehearsal',root:null,scope:owner,allowedFiles:['report.md']},
  prepare:dir=>mkdirSync(dir+'/out',{mode:0o700}),
  open:(path,options,dir)=>openArtifactLedger(path,{...options,root:dir+'/out'}),
  write:async store=>{
   const review=store.prepare({eventId:'recovery',file:'report.md',content:'# Recovery report'});
   return {id:review.id};
  },
  verify:(store,expected)=>{
   const record=store.inspect(expected.id);
   if(!record||record.state!=='awaiting_review')throw Error('RECOVERY_ARTIFACT_STATE');
   if(record.manifest.file!=='report.md')throw Error('RECOVERY_ARTIFACT_FILE');
  },
  torn:{sql:"UPDATE artifact_runs SET state='completed' WHERE event_id='recovery'",probe:"SELECT state FROM artifact_runs WHERE event_id='recovery'"}
 }
]);
export {owner,graph,dataflowInput,connectorDefinition,learningSeed,cycleScope,cycleInput};
