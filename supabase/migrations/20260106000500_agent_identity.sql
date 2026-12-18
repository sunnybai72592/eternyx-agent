-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/identity-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- Identity is the question the local rehearsal cannot answer: a preview that
-- keeps its accounts in one file on one machine has no identity system at
-- all. An account there is a row, a session there is a key in a map, and both
-- are gone when the process stops.
--
-- This candidate is the smallest honest identity store:
--
--   * an account is a row with a salted scrypt digest and never a password;
--   * a session is a row with the *hash* of the session token, so a database
--     that leaks does not hand out live sessions, and the row carries an
--     expiry and a revocation stamp;
--   * a password reset is a row with the hash of a one-use token, an expiry
--     and a used stamp, so a reset can be spent exactly once;
--   * every table is private to the Agent. No API role holds usage on the
--     schema and no API role holds a privilege on a table in it.
--
-- The role revokes are written so that they are safe on a database whose
-- roles are not the platform's: on a managed PostgreSQL that has no `anon`
-- or `authenticated` role, the block below simply does nothing rather than
-- failing the migration. The privacy property does not depend on those roles
-- existing: PUBLIC is revoked unconditionally, and the schema is reached by
-- the Agent's own connection and by nobody else.
--
-- What this does not close: this is a store, not a provider. There is no
-- email confirmation, no recovery channel, no multi-factor step and no
-- external identity provider behind these tables; the token in a reset row
-- has to reach a person by some other means. The sessions are revocable and
-- expiring, not federated.
CREATE SCHEMA eternyx_agent_identity;
REVOKE ALL ON SCHEMA eternyx_agent_identity FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_identity REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_identity REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_identity REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_identity REVOKE ALL ON ROUTINES FROM PUBLIC;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA eternyx_agent_identity FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_identity REVOKE ALL ON TABLES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_identity REVOKE ALL ON SEQUENCES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_identity REVOKE ALL ON FUNCTIONS FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_identity REVOKE ALL ON ROUTINES FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

-- One account. The email is the login and it is unique. The password is
-- never here: a salt and the scrypt digest are, and the digest is compared
-- by the application with a constant-time comparison.
CREATE TABLE eternyx_agent_identity.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE CHECK(octet_length(email) BETWEEN 3 AND 254),
  salt text NOT NULL CHECK(octet_length(salt) BETWEEN 16 AND 64),
  password_digest text NOT NULL CHECK(octet_length(password_digest) BETWEEN 32 AND 128),
  display_name text NOT NULL DEFAULT '' CHECK(octet_length(display_name) <= 160),
  theme text NOT NULL DEFAULT 'light' CHECK(theme IN ('dark','light','graphite','system')),
  accent text NOT NULL DEFAULT 'violet' CHECK(accent IN ('violet','blue','teal','amber','rose')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One session. The token is stored as its hash: a row that leaks gives an
-- attacker a digest, not a session. The expiry is a deadline the server
-- enforces on every lookup, and the revocation stamp is what "sign out
-- everywhere" writes.
CREATE TABLE eternyx_agent_identity.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES eternyx_agent_identity.accounts(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK(octet_length(token_hash) = 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX identity_sessions_account ON eternyx_agent_identity.sessions(account_id);
CREATE INDEX identity_sessions_expiry ON eternyx_agent_identity.sessions(expires_at);

-- One password reset. The token is stored as its hash, it expires, and the
-- used stamp is what makes it one-use. A spent reset is refused, and so is a
-- second attempt with the same token.
CREATE TABLE eternyx_agent_identity.password_resets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES eternyx_agent_identity.accounts(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK(octet_length(token_hash) = 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX identity_resets_account ON eternyx_agent_identity.password_resets(account_id);

-- A session that is expired or revoked is not a session. The lookup the
-- application makes asks for the live ones only, and the server compares the
-- deadline itself rather than trusting the caller's clock.
CREATE FUNCTION eternyx_agent_identity.live_session(p_token_hash text)
RETURNS TABLE(account_id uuid, session_id uuid, expires_at timestamptz)
LANGUAGE sql
STABLE
AS $$
  SELECT s.account_id, s.id, s.expires_at
  FROM eternyx_agent_identity.sessions s
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.expires_at > now();
$$;

-- Signing out everywhere is one statement, so no session of that account can
-- be missed by a loop that did not see every row. The function is written in
-- plpgsql because a SQL function that ends in an UPDATE returns the updated
-- rows, not a count, and a function that declares a count has to produce one.
CREATE FUNCTION eternyx_agent_identity.revoke_all_sessions(p_account_id uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  revoked integer;
BEGIN
  UPDATE eternyx_agent_identity.sessions
  SET revoked_at = now()
  WHERE account_id = p_account_id AND revoked_at IS NULL;
  GET DIAGNOSTICS revoked = ROW_COUNT;
  RETURN revoked;
END
$$;

-- A reset is spent exactly once. The used stamp is written by the same
-- statement that reads the row, so two concurrent attempts cannot both win.
CREATE FUNCTION eternyx_agent_identity.spend_reset(p_token_hash text)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  found uuid;
BEGIN
  UPDATE eternyx_agent_identity.password_resets
  SET used_at = now()
  WHERE token_hash = p_token_hash
    AND used_at IS NULL
    AND expires_at > now()
  RETURNING account_id INTO found;
  RETURN found;
END
$$;

-- The functions above were created after the first revoke block, and a
-- function is executable by PUBLIC by default. So the objects are revoked
-- again here, from PUBLIC and from the API roles: a routine nobody outside
-- the Agent may call is the property the schema promised.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_identity FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_identity FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_identity FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_identity FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_identity FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_identity FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_identity FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_identity FROM PUBLIC;
