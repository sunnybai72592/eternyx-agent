import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readdirSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
const root=fileURLToPath(new URL('../',import.meta.url));
function findBinaries(){
  const candidates=['/usr/lib/postgresql/17/bin','/usr/lib/postgresql/16/bin','/usr/lib/postgresql/15/bin','/usr/pgsql-17/bin','/usr/local/pgsql/bin'];
  for(const dir of candidates)if(existsSync(join(dir,'initdb'))&&existsSync(join(dir,'pg_ctl')))return dir;
  for(const dir of ['/usr/bin','/usr/local/bin'])if(existsSync(join(dir,'initdb'))&&existsSync(join(dir,'pg_ctl')))return dir;
  return null;
}
function run(bin,args,opts={}){return execFileSync(bin,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],...opts});}
export function rehearse({keep=false}={}){
  const bin=findBinaries();
  if(!bin)return {status:'skipped',reason:'no local PostgreSQL server binaries'};
  const data=mkdtempSync(join(tmpdir(),'eternyx-hosted-rehearsal-'));
  const socket=mkdtempSync(join(tmpdir(),'eternyx-rehearsal-sock-'));
  const port='55432';
  const env={...process.env,PGHOST:socket,PGPORT:port,PGUSER:'postgres',PGDATABASE:'postgres'};
  const psql=join(bin,'psql');
  const cleanup=()=>{try{run(join(bin,'pg_ctl'),['-D',data,'-m','immediate','stop'],{env});}catch{} if(!keep){rmSync(data,{recursive:true,force:true});rmSync(socket,{recursive:true,force:true});}};
  try{
    run(join(bin,'initdb'),['-D',data,'-U','postgres','--auth=trust','--no-sync','-E','UTF8','--locale=C']);
    run(join(bin,'pg_ctl'),['-D',data,'-l',join(data,'server.log'),'-o',`-k ${socket} -p ${port} -c listen_addresses=''`,'-w','start'],{env,stdio:'ignore'});
    const psqlRun=(file)=>run(psql,['-X','-v','ON_ERROR_STOP=1','-f',file],{env});
    const query=(sql)=>run(psql,['-X','-A','-t','-c',sql],{env}).trim();
    psqlRun(join(root,'db','hosted-rehearsal-fixture.sql'));
    const migrations=readdirSync(join(root,'supabase','migrations')).filter(f=>f.endsWith('.sql')).sort();
    for(const file of migrations)psqlRun(join(root,'supabase','migrations',file));
    psqlRun(join(root,'db','hosted-preflight.sql'));
    // The cross-host lease contract must hold on the generated migration,
    // not only on the candidate file it was generated from.
    psqlRun(join(root,'db','hosted-lease-acceptance.sql'));
    // The supervised runtime contract must hold on the generated migration
    // too, including the tool recomputation the business acceptance needs.
    psqlRun(join(root,'db','supervised-acceptance.sql'));
    // Every schema the Agent's migrations create, not only the first four.
    // A rollback that leaves one schema behind is a partial rollback, and a
    // partial rollback must not be reported as a clean one.
    const agentSchemas=['eternyx_agent_supervised','eternyx_agent_account','eternyx_agent_lease','eternyx_agent_tenant','eternyx_agent_identity','eternyx_agent_mission','eternyx_agent_execution','eternyx_agent_memory','eternyx_agent_ledger','eternyx_agent_lifecycle','eternyx_agent_supervision'];
    const schemaList=agentSchemas.map(name=>"'"+name+"'").join(',');
    const applied=query('SELECT count(*) FROM pg_namespace WHERE nspname IN ('+schemaList+')');
    if(applied!==String(agentSchemas.length))throw Error('PREFLIGHT_SCHEMA_COUNT_'+applied);
    const slots=query('SELECT count(*) FROM eternyx_agent_supervised.slots');
    if(slots!=='2')throw Error('PREFLIGHT_SLOT_COUNT_'+slots);
    const rollbacks=readdirSync(join(root,'supabase','rollback')).filter(f=>f.endsWith('.sql')).sort().reverse();
    for(const file of rollbacks)psqlRun(join(root,'supabase','rollback',file));
    const remaining=query('SELECT count(*) FROM pg_namespace WHERE nspname IN ('+schemaList+')');
    if(remaining!=='0')throw Error('ROLLBACK_LEFT_SCHEMA');
    for(const file of migrations)psqlRun(join(root,'supabase','migrations',file));
    psqlRun(join(root,'db','hosted-preflight.sql'));
    const reapplied=query('SELECT count(*) FROM pg_namespace WHERE nspname IN ('+schemaList+')');
    if(reapplied!==String(agentSchemas.length))throw Error('REAPPLY_SCHEMA_COUNT_'+reapplied);
    const leaked=query("SELECT count(*) FROM pg_roles r WHERE r.rolname IN ('anon','authenticated','service_role') AND ("+agentSchemas.map(name=>"has_schema_privilege(r.rolname,'"+name+"','USAGE')").join(' OR ')+")");
    if(leaked!=='0')throw Error('PREFLIGHT_LEAK');
    return {status:'passed',migrations:migrations.length,rollbacks:rollbacks.length};
  }catch(e){return {status:'failed',error:e.message,detail:String(e.stderr||'')};}
  finally{cleanup();}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const result=rehearse();
  if(result.status==='failed'){console.error('Hosted migration rehearsal failed: '+result.error+'\n'+result.detail);process.exitCode=1;}
  else if(result.status==='skipped'){console.log('Hosted migration rehearsal skipped: '+result.reason);}
  else console.log('Hosted migration rehearsal passed: '+result.migrations+' migrations applied, rolled back and reapplied');
}
