import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const source=read('db/quota-rehearsal-candidate.sql');
const rehearsal=read('db/quota-hosted-rollback-rehearsal.sql');

test('rollback rehearsal preserves the reviewed candidate internal implementation',()=>{
 const bytes=Buffer.from(source);
 assert.equal(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex'),'e9ac71cf41e3daec9a95423a3806f4d080c4a1a7');
 const start=source.indexOf('CREATE TABLE eternyx_quota_rehearsal.gate(');
 const end=source.indexOf('-- Prospective service surfaces');
 assert.ok(start>=0&&end>start);
 const internal=source.slice(start,end).replaceAll('eternyx_quota_rehearsal_owner','eternyx_intelligence_quota_owner').replaceAll('eternyx_quota_rehearsal','eternyx_intelligence_quota');
 assert.ok(rehearsal.includes(internal));
});

test('hosted review bundle is rollback-only and excludes service-facing routines',()=>{
 assert.equal((rehearsal.match(/^BEGIN;$/gm)||[]).length,1);
 assert.equal((rehearsal.match(/^ROLLBACK;$/gm)||[]).length,1);
 assert.doesNotMatch(rehearsal,/^\s*COMMIT\s*;/mi);
 assert.doesNotMatch(rehearsal,/SECURITY\s+DEFINER/i);
 assert.doesNotMatch(rehearsal,/CREATE FUNCTION eternyx_intelligence_quota\.(?:agent_|universe_|reviewer_)/i);
 assert.doesNotMatch(rehearsal,/GRANT\s+(?:EXECUTE|USAGE|SELECT|INSERT|UPDATE|DELETE)\b/i);
 assert.match(rehearsal,/QUOTA_ROLLBACK_INCOMPLETE/);
});

test('dedicated installer is non-superuser, and CI never targets a hosted database',()=>{
 const fixture=read('db/quota-hosted-installer-fixture.sql');
 assert.match(fixture,/CREATE ROLE eternyx_quota_restricted_installer NOLOGIN NOSUPERUSER CREATEROLE NOCREATEDB BYPASSRLS NOINHERIT/);
 const workflow=read('.github/workflows/postgres-acceptance.yml');
 assert.match(workflow,/SET SESSION AUTHORIZATION eternyx_quota_restricted_installer/);
 assert.match(workflow,/db\/quota-hosted-rollback-rehearsal\.sql/);
 assert.match(workflow,/for attempt in 1 2/);
});

test('disposable fixture includes the API gateway role checked by rollback rehearsal',()=>{
 const fixture=read('db/quota-hosted-installer-fixture.sql');
 assert.match(fixture,/CREATE ROLE authenticator NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;/);
 assert.match(fixture,/GRANT anon, authenticated, service_role TO authenticator WITH INHERIT FALSE, SET TRUE;/);
 assert.equal((rehearsal.match(/^REVOKE ALL ON .* FROM PUBLIC,anon,authenticated,service_role,authenticator;$/gm)||[]).length,3);
 assert.match(rehearsal,/FOREACH r IN ARRAY ARRAY\['anon','authenticated','service_role','authenticator'\]/);
});
