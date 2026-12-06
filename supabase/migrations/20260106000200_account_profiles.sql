-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/account-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
CREATE SCHEMA eternyx_agent_account;
REVOKE ALL ON SCHEMA eternyx_agent_account FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE eternyx_agent_account.profiles (
 user_id uuid PRIMARY KEY DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
 display_name text NOT NULL DEFAULT '' CHECK(octet_length(display_name)<=160),
 theme text NOT NULL DEFAULT 'system' CHECK(theme IN ('dark','light','system')),
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE eternyx_agent_account.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_account.profiles FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_account FROM PUBLIC,anon,authenticated,service_role;
-- Auth role alone is insufficient: permanent accounts only, exact owner.
-- Require the trusted top-level boolean claim, not user-editable metadata.
CREATE POLICY profile_read ON eternyx_agent_account.profiles FOR SELECT TO authenticated
 USING(user_id=(SELECT auth.uid()) AND (SELECT auth.jwt()->'is_anonymous')='false'::jsonb);
CREATE POLICY profile_create ON eternyx_agent_account.profiles FOR INSERT TO authenticated
 WITH CHECK(user_id=(SELECT auth.uid()) AND (SELECT auth.jwt()->'is_anonymous')='false'::jsonb);
CREATE POLICY profile_edit ON eternyx_agent_account.profiles FOR UPDATE TO authenticated
 USING(user_id=(SELECT auth.uid()) AND (SELECT auth.jwt()->'is_anonymous')='false'::jsonb)
 WITH CHECK(user_id=(SELECT auth.uid()) AND (SELECT auth.jwt()->'is_anonymous')='false'::jsonb);
-- Intentionally no API grants or schema exposure. Separate activation review.
