import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {migrationState,writeMigrations} from '../scripts/build-hosted-migration.mjs';
import {rehearse} from '../scripts/rehearse-hosted-migration.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
test('generated migrations are committed and match their reviewed candidates',()=>{
  const state=migrationState();
  assert.ok(state.length>=2);
  for(const item of state){
    assert.equal(item.migration,item.expectedMigration,'migration drift: '+item.file);
    assert.equal(item.rollback,item.expectedRollback,'rollback drift: '+item.file);
  }
});
test('migrations carry no transaction control and no API grants',()=>{
  for(const item of migrationState()){
    assert.doesNotMatch(item.migration,/^(BEGIN|COMMIT);$/m);
    assert.doesNotMatch(item.migration,/GRANT\s+[^;]*\bTO\s+(anon|authenticated|service_role)\b/i);
    assert.doesNotMatch(item.migration,/GRANT\s+[^;]*\bTO\s+public\b/i);
    assert.doesNotMatch(item.migration,/CREATE\s+POLICY[\s\S]*TO\s+service_role/i);
  }
});
test('supervised migration keeps the runtime unreachable through the API',()=>{
  const supervised=migrationState().find(i=>i.schema==='eternyx_agent_supervised');
  assert.ok(supervised);
  assert.match(supervised.migration,/CREATE SCHEMA eternyx_agent_supervised;/);
  assert.match(supervised.migration,/REVOKE ALL ON SCHEMA eternyx_agent_supervised FROM PUBLIC, anon, authenticated, service_role;/);
  assert.match(supervised.migration,/FORCE ROW LEVEL SECURITY/);
  assert.match(supervised.migration,/INSERT INTO eternyx_agent_supervised\.slots\(slot\) VALUES \(1\),\(2\);/);
});
test('account migration is owner bound and grants no API access yet',()=>{
  const account=migrationState().find(i=>i.schema==='eternyx_agent_account');
  assert.ok(account);
  assert.match(account.migration,/auth\.uid\(\)/);
  assert.match(account.migration,/is_anonymous/);
  assert.doesNotMatch(account.migration,/GRANT\b/i);
});
test('rollback scripts remove the whole schema',()=>{
  for(const item of migrationState()){
    // A migration that creates no schema has no schema to drop: its rollback
    // says so, and it must not name a schema it never made.
    if(item.schema===null||item.schema===undefined){
      assert.doesNotMatch(item.rollback,/DROP SCHEMA/);
      assert.match(item.rollback,/created\s+nothing/);
      continue;
    }
    assert.match(item.rollback,new RegExp('DROP SCHEMA IF EXISTS '+item.schema+' CASCADE;'));
  }
});
test('hosted rehearsal fixture never ships the CI auth shim into a migration',()=>{
  const fixture=readFileSync(join(root,'db','hosted-rehearsal-fixture.sql'),'utf8');
  assert.match(fixture,/NEVER applied to a hosted project/);
  for(const item of migrationState())assert.doesNotMatch(item.migration,/request\.jwt\.claims/);
  assert.doesNotMatch(readFileSync(join(root,'db','hosted-preflight.sql'),'utf8'),/INSERT INTO auth\.users/);
});
test('the hosted preflight is read only and asserts the private posture',()=>{
  const preflight=readFileSync(join(root,'db','hosted-preflight.sql'),'utf8');
  const statements=preflight.split('\n').filter(l=>!l.trim().startsWith('--')).join('\n');
  assert.doesNotMatch(statements,/^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|GRANT|REVOKE|TRUNCATE)\b/im);
  assert.match(preflight,/has_schema_privilege/);
  assert.match(preflight,/relforcerowsecurity/);
});
test('the migration generator is idempotent',()=>{
  const before=writeMigrations();
  const after=writeMigrations();
  assert.deepEqual(before,after);
  assert.equal(readdirSync(join(root,'supabase','migrations')).length,migrationState().length);
});
test('migrations apply, roll back and reapply on a disposable PostgreSQL',()=>{
  const result=rehearse();
  if(result.status==='skipped')return;
  assert.equal(result.status,'passed',result.error+' '+(result.detail||''));
});
