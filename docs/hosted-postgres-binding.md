# The hosted migrations, applied to a real PostgreSQL

The Agent's hosted schema existed as review candidates and as generated
migrations, but the only place it had ever been applied was a disposable
PostgreSQL instance that this repository started and destroyed itself. The
runtime therefore had never run against a Postgres that somebody else owned,
and the phrase "hosted execution" in the release gate was a rehearsal label
rather than a fact.

This closes that gap for the schema layer. `scripts/apply-hosted-migration.mjs`
applies the four reviewed migrations to a real PostgreSQL, verifies them with
the hosted acceptance scripts, and rolls them back, and it does so on a
managed instance as well as on a local one.

## Two targets, deliberately not interchangeable

The script knows two targets and refuses to blur them.

`rehearsal` is a managed PostgreSQL that is **not** the canonical store. The
platform shape, meaning the `anon`, `authenticated` and `service_role` roles
and the `auth` schema with `auth.uid()` and `auth.jwt()`, is supplied by the
disposable stand-in in `db/hosted-rehearsal-fixture.sql`. The stand-in is the
same one the local rehearsal uses and it is reduced: it proves migration and
rollback mechanics and the policy posture, not hosted authentication.

`supabase` is the canonical project, the dedicated Eternyx Agent project
`devnstkszrtftfvcunwo`. The platform supplies the roles and the auth schema
there, so the stand-in is never applied and no platform object is ever
created or replaced.

The boundaries are enforced rather than documented. A canonical run against a
host that is not a Supabase host is refused with `CANONICAL_TARGET_REQUIRED`.
A rehearsal run against a Supabase host is refused with
`REHEARSAL_STANDIN_REFUSED_ON_CANONICAL_HOST`, because applying the reduced
stand-in to the real project would replace the platform's own auth functions
with a shim that proves nothing. Every run also needs its own exact
confirmation phrase, so no run happens by accident.

## The credential never reaches a command argument

The connection URL is split into `PG*` environment variables for the child
process, so the password is never in the process table and never in a
printed line. The only thing that is ever printed is the host and the
database name. The URL may also carry `host`, `port`, `user` and `password`
as parameters, which is how a Unix socket instance is addressed, so a local
socket and a managed host use one code path.

## What was actually proven

On a managed PostgreSQL 17 instance, the four migrations were applied, and
`db/hosted-preflight.sql`, `db/supervised-acceptance.sql`,
`db/hosted-lease-acceptance.sql` and `db/hosted-tenant-acceptance.sql` all
passed against it. The tenant acceptance is the sharp one: it creates a weak
application role, switches into it, and shows that a session claiming one
tenant sees exactly one tenant's rows, that writing for another tenant is
refused by the policy rather than by a missing grant, and that a session with
no tenant claim sees nothing at all. The rollback then removed all four
schemas, and the same four migrations were applied again afterwards.

Two corrections were needed to make the hosted scripts run on a managed
instance rather than only on a local superuser, and both are visible in the
repository. The disposable stand-in is now idempotent, so it can be applied
to a long lived database rather than only to a throwaway one, and it grants
the platform roles to the stand-in owner, because the hosted acceptance
scripts switch into `anon`, `authenticated` and `service_role` to prove that
the policies deny the wrong actor. The tenant acceptance now grants its probe
role to the session inside the transaction and revokes it before dropping it,
which is what a non-superuser owner needs.

The release gate records the check as `hosted-postgres-apply-path-is-complete-and-guarded`.
`test/hosted-postgres-apply.test.mjs` applies, verifies, refuses a second
apply without a reset, and rolls back on a real PostgreSQL instance, and
checks the guards and the redaction of the credential.

## What this does not close

The canonical project was not touched. This work was proven against a managed
rehearsal database, and the stand-in it used is a reduced imitation of the
platform's auth: it proves that the migrations apply, that the policies
separate tenants, that the runtime schema is unreachable through the API
roles and that the rollback is complete. It does not prove hosted
authentication, hosted key management, hosted backups, point-in-time recovery
or anything about the real `auth.users` table, and those can only be proven
on the real project.

The Agent's runtime still does not talk to either database. The supervised
runtime in `src/objective-supervisor.mjs` runs against the local SQLite
store, and the hosted lease in `src/hosted-lease.mjs` is a rehearsal of the
Postgres lease semantics rather than a client of a live one. Applying the
schema is the precondition for that work, not the work itself.

The migrations are still the review candidates, and they are applied by a
script rather than by the Supabase CLI, so no migration ledger table records
what has been applied. A second apply without a reset is refused rather than
being made idempotent, so the operator must roll back before reapplying.

Finally, the acceptance scripts that prove tenant separation do so with a
stand-in `auth.uid()`, and they prove the policy logic, not the identity
that the platform will actually attach to a session.
