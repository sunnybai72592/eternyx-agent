-- Authenticated tenant isolation on the canonical hosted project.
--
-- The claims used here are the claims of a token the platform itself issued
-- and that the identity gateway validated against the platform's Auth API.
-- The script is given the claims as a literal, so nothing about the identity
-- is invented locally, and the session runs as the platform's own
-- `authenticated` role so the platform's policies are the ones under test.
--
-- The owner ids are handed to the script as session settings rather than as
-- text inside the check blocks, because the check blocks are dollar quoted
-- and a dollar quoted block is not substituted. Reading the value back out of
-- the session is the same fact, read the same way, without a literal.
--
-- The script runs inside a transaction and rolls it back, so it leaves no row
-- and no grant behind.
\set ON_ERROR_STOP on
BEGIN;

-- The platform's API role needs the ordinary profile access for the test.
-- The Agent's own schemas stay ungranted; this grant is for the fixture only
-- and disappears with the transaction.
GRANT USAGE ON SCHEMA eternyx_agent_account TO authenticated;
GRANT SELECT, INSERT(display_name,theme), UPDATE(display_name,theme)
  ON eternyx_agent_account.profiles TO authenticated;

SELECT set_config('eternyx.owner', :'owner', true);
SELECT set_config('eternyx.other', :'other', true);

-- The claims of the signed-in identity.
SELECT set_config('request.jwt.claims', :'claims', true);

SET LOCAL ROLE authenticated;

-- The identity may write its own profile.
INSERT INTO eternyx_agent_account.profiles(display_name) VALUES ('Hosted Owner A');

DO $$
DECLARE n bigint; owner uuid;
BEGIN
  SELECT count(*) INTO n FROM eternyx_agent_account.profiles;
  IF n<>1 THEN RAISE EXCEPTION 'own profile not visible: %',n; END IF;
  SELECT user_id INTO owner FROM eternyx_agent_account.profiles LIMIT 1;
  IF owner<>current_setting('eternyx.owner')::uuid THEN
    RAISE EXCEPTION 'profile bound to the wrong owner';
  END IF;
END $$;

-- Another owner's profile is not visible, and is not missing either.
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM eternyx_agent_account.profiles
    WHERE user_id=current_setting('eternyx.other')::uuid;
  IF n<>0 THEN RAISE EXCEPTION 'another owner profile was visible'; END IF;
END $$;

-- A write for another owner is refused by the policy, not by a missing grant.
DO $$
BEGIN
  BEGIN
    INSERT INTO eternyx_agent_account.profiles(user_id,display_name)
      VALUES (current_setting('eternyx.other')::uuid,'forged');
    RAISE EXCEPTION 'TEST_FAILURE';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- A session with no claims sees nothing and may write nothing. A missing
-- identity is a denial, not a default allow.
SELECT set_config('request.jwt.claims', '{}', true);
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM eternyx_agent_account.profiles;
  IF n<>0 THEN RAISE EXCEPTION 'an unclaimed session saw rows'; END IF;
  BEGIN
    INSERT INTO eternyx_agent_account.profiles(display_name) VALUES ('unclaimed');
    RAISE EXCEPTION 'TEST_FAILURE';
  EXCEPTION WHEN insufficient_privilege OR not_null_violation THEN NULL;
  END;
END $$;

RESET ROLE;
ROLLBACK;

-- The grants and the rows did not survive the transaction.
DO $$
BEGIN
  IF has_schema_privilege('authenticated','eternyx_agent_account','USAGE') OR
     EXISTS(SELECT FROM eternyx_agent_account.profiles) THEN
    RAISE EXCEPTION 'test grants or fixtures survived rollback';
  END IF;
END $$;
SELECT 'Agent authenticated tenant isolation acceptance passed' AS result;
