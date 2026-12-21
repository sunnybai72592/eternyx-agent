import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const sources=Object.freeze([
  {file:'20260106000100_supervised_runtime.sql',source:'db/supervised-candidate.sql',schema:'eternyx_agent_supervised'},
  {file:'20260106000200_account_profiles.sql',source:'db/account-candidate.sql',schema:'eternyx_agent_account'},
  {file:'20260106000300_cross_host_lease.sql',source:'db/hosted-lease-candidate.sql',schema:'eternyx_agent_lease'},
  {file:'20260106000400_tenant_isolation.sql',source:'db/hosted-tenant-candidate.sql',schema:'eternyx_agent_tenant'},
  {file:'20260106000500_agent_identity.sql',source:'db/identity-candidate.sql',schema:'eternyx_agent_identity'},
  {file:'20260106000600_agent_mission.sql',source:'db/mission-candidate.sql',schema:'eternyx_agent_mission'},
  {file:'20260106000700_agent_privilege_hardening.sql',source:'db/privilege-hardening-candidate.sql',schema:null,
   rollbackSql:'-- Manual rollback for 20260106000700_agent_privilege_hardening.sql. This migration created nothing:\n' +
     '-- it only revoked privileges. There is no object to drop, and putting the revoked\n' +
     '-- privileges back is an operator decision about a database this migration did not create.\n'},
  {file:'20260106000800_agent_execution.sql',source:'db/execution-candidate.sql',schema:'eternyx_agent_execution'},
  {file:'20260106000900_agent_memory.sql',source:'db/memory-candidate.sql',schema:'eternyx_agent_memory'},
  {file:'20260106001000_agent_ledger.sql',source:'db/ledger-candidate.sql',schema:'eternyx_agent_ledger'},
  {file:'20260106001100_agent_lifecycle.sql',source:'db/hosted-lifecycle-candidate.sql',schema:'eternyx_agent_lifecycle'},
 {file:'20260106001200_agent_supervision.sql',source:'db/hosted-supervision-candidate.sql',schema:'eternyx_agent_supervision'},
 {file:'20260106001300_hosted_failure_trace.sql',source:'db/hosted-failure-trace-candidate.sql',schema:'eternyx_agent_trace'},
 {file:'20260106001400_hosted_watch_state.sql',source:'db/hosted-watch-state-candidate.sql',schema:'eternyx_agent_watch'},
 {file:'20260106001500_hosted_observability.sql',source:'db/hosted-observability-candidate.sql',schema:'eternyx_agent_observability'}
]);
export function migrationDirectory(){return join(root,'supabase','migrations');}
export function rollbackDirectory(){return join(root,'supabase','rollback');}
const superseded=Object.freeze([
  '-- Review candidate, not a deployed Supabase migration.',
  '-- Target: the dedicated Agent development project only, after access and',
  '-- security review. Never apply to an existing Universe project. This is not a',
  '-- Supabase CLI migration and is not automatically deployed.',
  '-- Dormant account candidate. Keep schema unexposed; no hosted deployment.'
]);
function stripTransactionControl(sql){
  return sql.split('\n')
    .filter(line=>{const t=line.trim();return t!=='BEGIN;'&&t!=='COMMIT;';})
    .filter(line=>!superseded.includes(line.trim()))
    .join('\n').replace(/\n{3,}/g,'\n\n').trim();
}
export function buildMigrations(){
  return sources.map(({file,source,schema,rollbackSql})=>{
    const body=stripTransactionControl(readFileSync(join(root,source),'utf8'));
    const sql=[
      '-- Hosted migration for the dedicated Eternyx Agent project only.',
      '-- Generated from '+source+' by scripts/build-hosted-migration.mjs. Do not edit by hand.',
      '-- Not applied. The schema stays unexposed and ungranted until the activation review.',
      '-- The Supabase CLI applies this file inside a single transaction.',
      body,
      ''
    ].join('\n');
    const rollback=typeof rollbackSql==='string'?rollbackSql:[
      '-- Manual rollback for '+file+'. The schema is private to the Agent, so dropping it',
      '-- removes every object this migration created. Review before running against a',
      '-- hosted project: this is irreversible for the data inside the schema.',
      'DROP SCHEMA IF EXISTS '+schema+' CASCADE;',
      ''
    ].join('\n');
    return {file,sql,schema,source,rollbackFile:file.replace(/\.sql$/,'.down.sql'),rollback};
  });
}
export function writeMigrations(){
  const migrations=buildMigrations();
  mkdirSync(migrationDirectory(),{recursive:true});
  mkdirSync(rollbackDirectory(),{recursive:true});
  const written=[];
  for(const item of migrations){
    writeFileSync(join(migrationDirectory(),item.file),item.sql);
    writeFileSync(join(rollbackDirectory(),item.rollbackFile),item.rollback);
    written.push(item.file,item.rollbackFile);
  }
  return written.sort();
}
export function migrationState(){
  const migrations=buildMigrations();
  return migrations.map(item=>({
    file:item.file,
    schema:item.schema,
    source:item.source,
    migration:existsSync(join(migrationDirectory(),item.file))?readFileSync(join(migrationDirectory(),item.file),'utf8'):null,
    rollback:existsSync(join(rollbackDirectory(),item.rollbackFile))?readFileSync(join(rollbackDirectory(),item.rollbackFile),'utf8'):null,
    expectedMigration:item.sql,
    expectedRollback:item.rollback
  }));
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{console.log('Hosted migrations prepared: '+writeMigrations().join(', '));}
  catch(e){console.error(e.message);process.exitCode=1;}
}
