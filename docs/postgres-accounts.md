# Identity and profile foundation (dormant candidate)

The separate, unexposed eternyx_agent_account schema contains one profile per auth.users ID. It contains display name and appearance only; no passwords, email, administrative flags or entitlements. The default owner is auth.uid(). RLS requires the exact owner and a top-level boolean is_anonymous=false. Missing claims, anonymous users and user-editable metadata do not grant access. Proposed authenticated permissions are SELECT and column-specific INSERT/UPDATE on display_name and theme only; owner and creation date cannot be supplied or changed by a client. No delete grant. Auth-user deletion cascades to the profile.

No actual account grants are installed by the candidate. CI temporarily applies the prospective grants in a transaction and rolls them back. Tests use a disposable vanilla PostgreSQL 17 database with test-only auth.uid()/auth.jwt() shims; these simulate trusted gateway claims and are NOT JWT verification. Never apply the CI fixture to Supabase. The existing execution schema stays locked.

Before deployment: confirm the dedicated Agent project, unexposed schemas, hosted grants, real Supabase Auth behavior, JWT signing and session revocation, email verification, signup abuse controls, recovery redirects and rate limits. Profile authorization relies on the gateway's validated JWT and does not immediately revoke an already-issued token; sensitive execution requires separate live session validation. No sign-up/sign-in UI, auth provider configuration, credentials, actual users, or cloud deployment included. No paid infrastructure or Universe changes.

Reference: https://supabase.com/docs/guides/auth/auth-anonymous/access-control
