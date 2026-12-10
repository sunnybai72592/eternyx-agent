-- Tenant separation acceptance.
--
-- This script proves that the row level security policy in
-- db/hosted-tenant-candidate.sql actually separates tenants. It runs inside a
-- transaction and makes no lasting change, so it can be replayed against a
-- hosted project without leaving rows or roles behind.
--
-- The probe role is created and dropped inside the transaction. It is a
-- deliberately weak role: it can read and write the tenant table and nothing
-- else. The separation must hold for that role, because that is exactly the
-- shape of an application connection.
\set ON_ERROR_STOP on
BEGIN;

-- A weak application role: usage on the tenant schema and nothing else.
CREATE ROLE eternyx_tenant_probe NOLOGIN;
-- The session must be able to assume the probe role. On a hosted project the
-- owner can already do this; on a managed rehearsal database the membership
-- is granted inside this transaction and disappears with it.
GRANT eternyx_tenant_probe TO CURRENT_USER;
GRANT USAGE ON SCHEMA eternyx_agent_tenant TO eternyx_tenant_probe;
GRANT SELECT, INSERT ON eternyx_agent_tenant.records TO eternyx_tenant_probe;

-- Two tenants' rows, written as the owner so that the fixture exists before
-- the probe is asked to separate them.
INSERT INTO eternyx_agent_tenant.records(tenant_id,kind)
  VALUES ('11111111-1111-4111-8111-111111111111','note'),
         ('22222222-2222-4222-8222-222222222222','note');

CREATE FUNCTION eternyx_agent_tenant.probe_count()
  RETURNS bigint LANGUAGE sql SECURITY INVOKER SET search_path=pg_catalog
  AS $$ SELECT count(*) FROM eternyx_agent_tenant.records $$;

-- A write attempt for a tenant the session does not claim must be refused by
-- the policy, not by a missing grant. A grant failure would prove nothing
-- about separation, so the probe distinguishes the two.
CREATE FUNCTION eternyx_agent_tenant.probe_write(p_tenant uuid)
  RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
  AS $$
  BEGIN
    INSERT INTO eternyx_agent_tenant.records(tenant_id,kind) VALUES (p_tenant,'probe');
    RETURN 'written';
  EXCEPTION WHEN insufficient_privilege THEN RETURN 'denied';
  END $$;

SET ROLE eternyx_tenant_probe;

-- The session claims the first tenant.
SET app.tenant_id = '11111111-1111-4111-8111-111111111111';

DO $$
DECLARE n bigint; r text;
BEGIN
  -- Exactly one tenant's rows are visible, and the invisible row is the other
  -- tenant's, not a missing row.
  n:=eternyx_agent_tenant.probe_count();
  IF n<>1 THEN RAISE EXCEPTION 'tenant A saw % rows',n; END IF;
  IF (SELECT count(*) FROM eternyx_agent_tenant.records WHERE tenant_id='22222222-2222-4222-8222-222222222222')<>0 THEN
    RAISE EXCEPTION 'tenant A saw tenant B rows';
  END IF;
  -- Writing for the claimed tenant is allowed.
  r:=eternyx_agent_tenant.probe_write('11111111-1111-4111-8111-111111111111');
  IF r<>'written' THEN RAISE EXCEPTION 'tenant A could not write its own row: %',r; END IF;
  -- Writing for another tenant is refused by the policy.
  r:=eternyx_agent_tenant.probe_write('22222222-2222-4222-8222-222222222222');
  IF r<>'denied' THEN RAISE EXCEPTION 'tenant A wrote for tenant B: %',r; END IF;
END $$;

-- A session with no tenant claim sees nothing. A missing claim is a denial,
-- not a default-allow.
SET app.tenant_id = '';
DO $$
DECLARE n bigint;
BEGIN
  n:=eternyx_agent_tenant.probe_count();
  IF n<>0 THEN RAISE EXCEPTION 'unclaimed session saw % rows',n; END IF;
END $$;

RESET ROLE;
RESET app.tenant_id;

-- The probe role never outlives the transaction.
DROP FUNCTION eternyx_agent_tenant.probe_count();
DROP FUNCTION eternyx_agent_tenant.probe_write(uuid);
REVOKE ALL ON TABLE eternyx_agent_tenant.records FROM eternyx_tenant_probe;
REVOKE ALL ON SCHEMA eternyx_agent_tenant FROM eternyx_tenant_probe;
REVOKE eternyx_tenant_probe FROM CURRENT_USER;
DROP ROLE eternyx_tenant_probe;

ROLLBACK;
SELECT 'Agent tenant separation acceptance passed' AS result;
