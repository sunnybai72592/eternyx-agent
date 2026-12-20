# Privilege hardening

A schema says in its own SQL that no API role may reach it. Saying it is not
the same as proving it, and on a managed database the difference is real: the
platform hands `anon`, `authenticated` and `service_role` privileges by
default, PostgreSQL grants `EXECUTE` on a new function to `PUBLIC` by
default, and a schema migrated *before* the revocations were added still
holds whatever it was given.

This page is about the check, the forward fix and the proof that both work.

* `src/hosted-privilege-audit.mjs` — the effective-privilege audit.
* `src/hosted-privilege-drill.mjs` — the drill, against a real database.
* `src/hosted-privilege-cli.mjs` — the operator entry point.
* `db/privilege-hardening-candidate.sql` — the reviewed forward hardening.
* `supabase/migrations/20260106000700_agent_privilege_hardening.sql` — the
  hosted migration generated from it, and its manual rollback beside it.
* `test/hosted-privilege-audit.test.mjs` — the offline half.

## The audit asks the server, not the repository

The audit does not read what a candidate file *said*. For every relation,
every sequence and every routine in every `eternyx_agent_*` schema, it asks
PostgreSQL what a role may *effectively* do, through `has_schema_privilege`,
`has_table_privilege`, `has_sequence_privilege` and `has_function_privilege`.
Those answer for a role with its memberships and its inherited grants, so a
privilege that arrives through `PUBLIC` or through another role is counted
rather than hidden.

The roles it asks about are `anon`, `authenticated`, `service_role` and
`PUBLIC`. `PUBLIC` is counted as a role because PostgreSQL treats it as one
for this purpose, and because a routine that `PUBLIC` may execute is a
routine the whole world may execute.

The audit is exhaustive on purpose: an audit that checks one representative
table is a spot check, and a spot check is what let the leak through in the
first place.

**The positive control.** A clean audit of an empty database is a clean audit
of nothing. So the audit also checks that the role the Agent runs as can
still read every relation it owns. If that control fails, the audit fails
even when it found no violation.

## The forward fix

`db/privilege-hardening-candidate.sql` is the fix for a database that was
migrated before the revocations existed. For every Agent schema that exists
it:

* revokes the schema from `PUBLIC` and from the API roles;
* revokes **every existing table, view, sequence, function and procedure** in
  it from `PUBLIC` and from the API roles;
* revokes the *default privileges* of the schema, so an object created later
  does not get the privilege back.

The revokes are written so that they are safe on a database whose roles are
not the platform's: a role that does not exist is skipped rather than failing
the migration. `PUBLIC` is revoked unconditionally, so the privacy property
does not depend on those roles existing. The Agent's own role keeps
everything it owns — nothing here takes a privilege away from the role the
Agent runs as.

**The order matters, and it was wrong once.** The identity and mission
candidates used to revoke the API roles *before* their tables were created. A
revoke on a table that does not exist yet is a revoke on nothing, so those
schemas were created with the platform's default privileges in place. Both
candidates now revoke the objects again after the last `CREATE`, and the
offline test checks that the revoke comes after the objects exist.

## The drill

```
npm run hosted:privilege:rehearsal
```

The drill, against a real hosted PostgreSQL:

1. creates the mission and identity schemas — every table, sequence and
   function of both — and audits the effective privileges over them;
2. **shows that a newly created schema is clean.** A leak in a candidate is a
   failure of the candidate, not something the forward migration excuses;
3. counts the **legacy** violations of the schemas that were already there.
   These are reported, not failed on the spot: the forward migration exists
   precisely to clear them;
4. **grants a privilege on purpose and shows the audit sees it.** A hardening
   nobody has seen fail is a hardening nobody has proved works;
5. applies the forward migration — the same file an operator would apply — and
   shows the audit sees the deliberate grant gone;
6. proves the isolation the schema enforces: a mission written under one
   tenant is invisible to another, a mission written by one account is
   invisible to another, and **one account's password does not open another
   account's session**. The two accounts are registered with two *different*
   secrets, because a credential check between two accounts that share a
   password proves nothing.

The drill cleans up only what it created: its own rows, and the schemas it
created. A schema that was already there is left alone.

## What this does not close

It reads the database's own catalogue, so it proves what the database would
enforce and not what the HTTP surface in front of it exposes — the API
isolation drill proves the runtime refusal, and neither of them proves that
the platform's own edge will not add a route. It reads the privileges as
they are at that moment, so a migration applied after the audit is not covered
by it; that is why this is a gate leg and not a one-time check. It does not
cover roles a deployment adds later, and it does not cover a platform that
grants privileges through a role the audit does not know about — the
enumeration is of the roles the platform names.

The identities it creates are drill identities in the rehearsal database, not
people. The audit proves the *privileges*; it does not prove the identity
model, the hosted memories, the hosted cost ledger or the scheduler, so this
slice did not close the deployment gate P3, and the release gate still reports
`productionReady: false`.
