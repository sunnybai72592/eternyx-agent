# Hosted migration and rollback rehearsal

The backend direction is the hosted Supabase project. This page records the
migration artifacts that turn the dormant PostgreSQL candidates into a
reviewable hosted deployment, and the rehearsal that proves the migration
applies, rolls back and reapplies without touching a hosted database.

Nothing here connects to a hosted project, creates an account, enables an API
grant, exposes a schema or spends money. The rehearsal runs against a
throwaway local PostgreSQL instance and is the only thing the repository runs.

## What exists now

| Artifact | Purpose |
| --- | --- |
| `supabase/config.toml` | Supabase CLI configuration for the dedicated Agent project `devnstkszrtftfvcunwo`. Exposes only the default `public` and `graphql_public` API schemas. Not applied by this repository. |
| `supabase/migrations/20260106000100_supervised_runtime.sql` | The supervised runtime schema: reviewed objectives, durable checkpoints, the cancellation ledger and the two fixed slots. Generated from `db/supervised-candidate.sql`. |
| `supabase/migrations/20260106000200_account_profiles.sql` | One owner-bound profile per account. Generated from `db/account-candidate.sql`. |
| `supabase/rollback/*.down.sql` | The manual rollback for each migration. `DROP SCHEMA ... CASCADE` removes the schema and everything the migration created. |
| `db/hosted-preflight.sql` | Read-only posture assertions for a deployed Agent schema. Makes no change. |
| `db/hosted-rehearsal-fixture.sql` | A reduced Supabase-shaped stand-in used only by the local rehearsal. Never applied to a hosted project. |
| `scripts/build-hosted-migration.mjs` | Generates the migration and rollback files from the reviewed candidates, so the two cannot drift apart. |
| `scripts/rehearse-hosted-migration.mjs` | Applies the migrations on a disposable PostgreSQL instance, runs the preflight, rolls back, reapplies and checks the posture again. |
| `test/hosted-migration.test.mjs` | Drift, privilege and rehearsal coverage. |

## Commands

```
npm run migrate:hosted      # regenerate the migration and rollback files
npm run rehearse:hosted     # apply, roll back and reapply on a disposable instance
node --test test/hosted-migration.test.mjs
```

The rehearsal needs a local PostgreSQL server binary. It looks for
`initdb` and `pg_ctl` under `/usr/lib/postgresql/*/bin`, `/usr/pgsql-*/bin`,
`/usr/local/pgsql/bin` and the system path. Without one it reports `skipped`
rather than passing silently, and the release gate records the check as
skipped instead of passed.

CI runs the same rehearsal in `.github/workflows/postgres-acceptance.yml`
against PostgreSQL 17, and the local release gate records
`hosted-migration-apply-rollback-reapply`.

## The migration

The migration is generated, not hand written. `db/supervised-candidate.sql` and
`db/account-candidate.sql` are the reviewed candidates; the generator strips
their transaction control, replaces the candidate header and adds the migration
header. `test/hosted-migration.test.mjs` fails if the committed file and the
generated file differ, so a change to a candidate cannot reach a migration
without review.

The migration keeps the reviewed posture exactly:

- the schema is created private and `REVOKE ALL` is applied to `PUBLIC`,
  `anon`, `authenticated` and `service_role`;
- row level security is enabled *and* forced on every table;
- the supervised runtime has no policies and no API grants at all;
- the account schema has three owner-bound policies and still no table grant,
  because activation is a separate reviewed step;
- no transaction control is left in the file, because the Supabase CLI already
  applies a migration inside one transaction.

The migration references `auth.users`, `auth.uid()` and `auth.jwt()`. Those are
provided by the hosted project. The migration never creates them, and
`db/ci-fixture.sql` is never part of a migration.

## The rollback

Each migration has a matching `supabase/rollback/<name>.down.sql`. The
rollback drops the whole schema, so it is complete and it is irreversible for
the data inside that schema. The rehearsal proves the sequence:

1. apply the fixture and the migrations;
2. run the read-only preflight and assert both schemas exist with the private
   posture and exactly two slots;
3. apply the rollbacks in reverse order and assert no Agent schema remains;
4. apply the migrations again and assert the same posture as in step 2.

A rollback that leaves a schema behind, or a reapply that changes the posture,
fails the rehearsal.

## The preflight

`db/hosted-preflight.sql` is read-only and is meant to be run against the
hosted project after a migration and before any activation review. It asserts
that the supervised schema exists, that no API role holds usage on either
Agent schema, that no API role holds a table privilege on the supervised
runtime, that row level security is enabled and forced on all four supervised
tables, that the supervised runtime has no policies, that exactly two slots
exist, and that the account schema, when present, is forced and carries no
more than its three reviewed policies.

## What is still locked

- No migration has been applied to a hosted database. Applying one requires
  explicit deployment authorization from the owner.
- The dedicated project reference must be confirmed before any hosted step.
  This project must never be pointed at an existing Universe project.
- Hosted settings, real JWTs, the REST surface, `pg_cron` and account
  isolation across real users remain unverified.
- The digest function in the hosted schema is the PostgreSQL canonical form
  and is not interchangeable with the local `JSON.stringify` digest. A receipt
  produced by one cannot be replayed against the other.
- Enabling any `anon` or `authenticated` grant is a separate reviewed step.
  The two-account hosted acceptance is the evidence that must pass first.

See `docs/postgres-foundation.md` for the schema rationale and
`docs/blueprint-status.md` for the ordered acceptance work.
