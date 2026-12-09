# Commercial Foundation Phase 03D1 — restricted-installer rehearsal and hosted review

Decision: review only; no hosted mutation or live dispatch authorized. Baseline Agent main 9f0e571c8eaf4eac528e8b7bfd6b5d75b5bb20c2. PR #197 passed six PR/main workflows. Phase 03C2's quota candidate passed disposable PostgreSQL acceptance.

## Hosted metadata (read-only observation, 2026-12-09)

Dedicated Agent project devnstkszrtftfvcunwo, organization ETERNYX Intelligence, PostgreSQL 17.12, healthy. Dashboard labels main PRODUCTION; no hosted writes authorized. Existing system schemas remain protected. The earlier preflight found no application tables in public, no Eternyx schema, no quota roles and no migration ledger. The second metadata-only read returned transaction_read_only=on; session role postgres, non-superuser, CREATEROLE, BYPASSRLS, database CREATE permitted; 24 default ACL entries across the database; candidate name collision absent for the original rehearsal schema/roles. The exposed-schema session setting returned NULL, which is not evidence of actual Data API exposure. No account records, credentials, secrets or user content inspected. New proposed schema/role names require their own live collision check before any separately authorized rehearsal.

## Scope

The rollback-only review script extracts the three tables, owner policies and six internal routines from the accepted quota candidate (source Git blob e9ac71cf41e3daec9a95423a3806f4d080c4a1a7). It renames the private schema to eternyx_intelligence_quota and owner to eternyx_intelligence_quota_owner. It excludes every prospective service wrapper and all SECURITY DEFINER routines. The new owner is NOLOGIN, non-superuser, no BYPASSRLS, no database/role creation privileges. The installer temporarily obtains SET ROLE inside the transaction, creates the schema for this owner, and creates objects under that owner. No schema usage, table access, routine execution or service credentials are granted. Explicitly revoke PUBLIC and all four known API roles. The owner-only RLS policies are intended for internal synthetic exercise, not application access.

The isolated CI fixture emulates the observed installer attributes using a non-superuser role with CREATEROLE and BYPASSRLS. SET SESSION AUTHORIZATION ensures RESET ROLE returns to that restricted installer, not the CI superuser. Run the full rollback-only rehearsal twice in separate sessions on the disposable PG17 container. Test synthetic reserve/claim/uncertain/hold/reconcile, ACLs, forced RLS, owner attributes, fixed search paths and exact routine count. The transaction rolls back role creation, temporary membership, schema and rows; check absence afterwards. The existing quota candidate's contention and other acceptance tests remain unchanged. Source tests pin the internal implementation to its reviewed blob and exclude activation surfaces. A non-superuser local role is an approximation of the hosted platform, not proof that managed Supabase permits every operation.

## Future hosted decision

1. Owner confirms an isolated staging destination, or explicitly authorizes a separately reviewed rollback-only rehearsal on the named protected Agent project. Production remains protected by default. No new paid infrastructure.
2. Verify exact target and new schema/role collisions, actual Data API exposed schemas, role memberships/default ACLs and privileges through read-only preflight. Confirm operational workload and recovery/backup posture. The dashboard reported no backups; do not assume recovery is available.
3. Review the exact rollback-only script and expected catalog evidence. No COMMIT, no live data, no login credentials, no public grants. Never apply the CI fixture to Supabase.
4. Separate a future persistent migration from this rehearsal. Review owner lifecycle, least-privilege service identity, migration history, rollback constraints and actual hosted acceptance. Do not convert this script to a persistent migration by deleting ROLLBACK. Existing Supabase migrations and deployment workflows stay unchanged.
5. Bind authenticated tenant/actor identities, account-level quotas and customer limits; design real dispatch ownership and independent provider billing reconciliation before any live request. Synthetic outcomes and evidence UUIDs do not attest actual cost.
6. Exact Meta endpoint eligibility, geographic/commercial terms and provider pricing/retention still require qualification. User-provided account evidence confirms zero key limit, zero balance and no auto-top-up; model eligibility and account training restrictions are not endpoint-specific attestation.

References: https://supabase.com/docs/guides/database/postgres/roles ; https://supabase.com/docs/guides/api/securing-your-api ; https://supabase.com/docs/guides/api/using-custom-schemas ; https://supabase.com/changelog.md (reviewed 2026-12-09; scoped OAuth and CLI v3 changes noted). No new SDK, alpha features or CLI deployment introduced.

No persistent migration, hosted roles or schema created; no deployment, external inference, paid infrastructure or credential changes. CI execution pending.
