\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE r text; s text; n bigint; v jsonb;
BEGIN
 -- No role may reach the lease schema, its tables or its functions.
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_schema_privilege(r,'eternyx_agent_lease','USAGE') OR has_schema_privilege(r,'eternyx_agent_lease','CREATE') THEN
   RAISE EXCEPTION 'lease schema leaked: %',r;
  END IF;
  FOREACH s IN ARRAY ARRAY['leases','lease_events','lease_meta'] LOOP
   IF has_table_privilege(r,'eternyx_agent_lease.'||s,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'lease table leaked: % %',r,s;
   END IF;
  END LOOP;
  IF has_function_privilege(r,'eternyx_agent_lease.acquire(text,text,integer)','EXECUTE') THEN
   RAISE EXCEPTION 'lease function leaked: %',r;
  END IF;
 END LOOP;
 -- The lease schema is default deny and unreachable through the API.
 IF (SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
     WHERE s.nspname='eternyx_agent_lease' AND c.relkind='r'
       AND c.relrowsecurity AND c.relforcerowsecurity)<>3 THEN
  RAISE EXCEPTION 'lease RLS not enabled and forced';
 END IF;
 IF EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='eternyx_agent_lease') THEN
  RAISE EXCEPTION 'unexpected lease policy';
 END IF;
 -- The first acquisition takes fence one.
 v:=eternyx_agent_lease.acquire('queue:objectives','host-a',60);
 IF (v->>'fence')::bigint IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'first fence is not one'; END IF;
 IF (v->>'holder') IS DISTINCT FROM 'host-a' THEN RAISE EXCEPTION 'holder not recorded'; END IF;
 -- A live lease is exclusive: another host is told so, never served.
 BEGIN
  PERFORM eternyx_agent_lease.acquire('queue:objectives','host-b',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'LEASE_HELD' THEN RAISE; END IF;
 END;
 -- The holder that owns the lease may renew it.
 IF eternyx_agent_lease.renew('queue:objectives','host-a',1,60) IS NULL THEN
  RAISE EXCEPTION 'renew did not return an end';
 END IF;
 -- A host that does not hold the fence can neither renew nor release.
 BEGIN
  PERFORM eternyx_agent_lease.renew('queue:objectives','host-b',1,60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'LEASE_FENCE_LOST' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_lease.renew('queue:objectives','host-a',7,60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'LEASE_FENCE_LOST' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_lease.release('queue:objectives','host-b',1);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'LEASE_FENCE_LOST' THEN RAISE; END IF;
 END;
 -- The holder may release, and the lease becomes available again.
 PERFORM eternyx_agent_lease.release('queue:objectives','host-a',1);
 IF (SELECT state FROM eternyx_agent_lease.leases WHERE name='queue:objectives')<>'released' THEN
  RAISE EXCEPTION 'release did not release';
 END IF;
 IF (SELECT expires_at FROM eternyx_agent_lease.leases WHERE name='queue:objectives') IS NOT NULL THEN
  RAISE EXCEPTION 'released lease kept an end';
 END IF;
 -- Reacquisition after a release keeps the fence monotonic.
 v:=eternyx_agent_lease.acquire('queue:objectives','host-b',60);
 IF (v->>'fence')::bigint IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'fence is not monotonic'; END IF;
 -- An expired lease may be taken over, and the takeover fences the old holder
 -- out: the previous host can no longer renew or release.
 UPDATE eternyx_agent_lease.leases SET state='held',expires_at=clock_timestamp()-interval '1 minute'
  WHERE name='queue:objectives';
 BEGIN
  PERFORM eternyx_agent_lease.renew('queue:objectives','host-b',2,60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'LEASE_EXPIRED' THEN RAISE; END IF;
 END;
 v:=eternyx_agent_lease.acquire('queue:objectives','host-c',60);
 IF (v->>'fence')::bigint IS DISTINCT FROM 3 THEN RAISE EXCEPTION 'takeover did not bump the fence'; END IF;
 BEGIN
  PERFORM eternyx_agent_lease.renew('queue:objectives','host-b',2,60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'LEASE_FENCE_LOST' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_lease.release('queue:objectives','host-b',2);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'LEASE_FENCE_LOST' THEN RAISE; END IF;
 END;
 -- The fenced-out host cannot touch the lease of the host that replaced it.
 PERFORM eternyx_agent_lease.release('queue:objectives','host-c',3);
 IF (SELECT holder FROM eternyx_agent_lease.leases WHERE name='queue:objectives')<>'host-c' THEN
  RAISE EXCEPTION 'release changed the wrong holder';
 END IF;
 -- Expiry is explicit and recorded, never silent.
 UPDATE eternyx_agent_lease.leases SET state='held',expires_at=clock_timestamp()-interval '1 minute'
  WHERE name='queue:objectives';
 n:=eternyx_agent_lease.expire_due();
 IF n<>1 THEN RAISE EXCEPTION 'expired lease not reaped'; END IF;
 IF (SELECT state FROM eternyx_agent_lease.leases WHERE name='queue:objectives')<>'released' THEN
  RAISE EXCEPTION 'expired lease not released';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM eternyx_agent_lease.lease_events WHERE name='queue:objectives' AND kind='expired') THEN
  RAISE EXCEPTION 'expiry was not recorded';
 END IF;
 IF eternyx_agent_lease.expire_due()<>0 THEN RAISE EXCEPTION 'reaping is not idempotent'; END IF;
 -- Invalid inputs are refused rather than normalised.
 BEGIN
  PERFORM eternyx_agent_lease.acquire('bad name','host-a',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'INVALID_LEASE_NAME' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_lease.acquire('queue:objectives','host-a',0);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'INVALID_LEASE_TTL' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_lease.acquire('queue:other','host a',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'INVALID_LEASE_HOLDER' THEN RAISE; END IF;
 END;
 -- The event chain is hash chained and verifies.
 IF (SELECT (eternyx_agent_lease.verify_chain()->>'valid')::boolean) IS DISTINCT FROM true THEN
  RAISE EXCEPTION 'event chain does not verify';
 END IF;
 -- The append-only guarantee lives in the schema.
 BEGIN
  UPDATE eternyx_agent_lease.lease_events SET kind='released' WHERE seq=1;
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'LEASE_APPEND_ONLY' THEN RAISE; END IF;
 END;
 BEGIN
  DELETE FROM eternyx_agent_lease.lease_events WHERE seq=1;
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'LEASE_APPEND_ONLY' THEN RAISE; END IF;
 END;
 -- Every entry links to its predecessor.
 IF (SELECT count(*) FROM eternyx_agent_lease.lease_events e
     WHERE e.seq>1 AND e.prev_hash<>(SELECT entry_hash FROM eternyx_agent_lease.lease_events p WHERE p.seq=e.seq-1))<>0 THEN
  RAISE EXCEPTION 'chain link missing';
 END IF;
END $$;
ROLLBACK;
SELECT 'Agent cross-host lease acceptance passed' AS result;
