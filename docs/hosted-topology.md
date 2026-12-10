# Production topology

This page describes the shape of the thing that runs the Agent in production:
where the data lives, who may reach it, how one tenant is kept away from
another, how a credential is taken back, and what was actually verified.

The previous phase left the hosted story spread across a migration, a
rollback, a preflight script and a rehearsal. Each of those was correct and
none of them answered the operational questions. This phase makes the
topology explicit and checkable.

## The four questions

| Question | Where it is answered | What is enforced |
| --- | --- | --- |
| What is the connection? | `parseHostedConnection`, `resolveHostedConfiguration` | Transport security, a real remote host, a password, a project reference |
| How are tenants separated? | `planTenantIsolation`, `db/hosted-tenant-candidate.sql` | A tenant column in the row, forced row level security, one isolation policy |
| How is a credential taken back? | `openHostedKeyRing` | Versioned rotation, immediate revocation, no recoverable secret on disk |
| What was verified? | `hostedReadinessReport` | The hosted leg is reported as unverified unless a hosted probe actually ran |

## Connection posture

`parseHostedConnection` refuses a connection rather than repairing it, and
each refusal has its own reason:

- `HOSTED_CONNECTION_MISSING` — no URL at all;
- `HOSTED_CONNECTION_UNSUPPORTED_SCHEME` — not `postgres:` or `postgresql:`;
- `HOSTED_CONNECTION_LOCAL` — `localhost`, `127.0.0.1`, `::1` or `0.0.0.0`,
  because a local socket with a hosted name is not a hosted connection;
- `HOSTED_CONNECTION_MISSING_PASSWORD`;
- `HOSTED_CONNECTION_NO_TRANSPORT_SECURITY` — no `sslmode`, or a mode that
  is not `require`, `verify-ca` or `verify-full`. `sslmode=disable` is
  refused here.

The returned descriptor never carries the password. It carries a
`fingerprint` of host, port and database, so two configurations can be
compared without either of them being disclosed.

`resolveHostedConfiguration` additionally requires
`ETERNYX_HOSTED_PROJECT_REF`, a reference matching `[a-z0-9]{12,40}`. The
repository is deliberately not the authority on which hosted project belongs
to the Agent: the operator states it, and the configuration refuses to exist
without it.

## Tenant separation

The hosted posture proves that no API role reaches the Agent schemas. That
is the right default and it also means the tenant separation was never
exercised: there were no tenant rows, so there was nothing to separate.

`db/hosted-tenant-candidate.sql` adds the smallest thing that can prove it.
One Agent-owned table carries a `tenant_id` column that is part of the row,
row level security is enabled *and* forced, and one policy admits a row only
when the session's tenant claim matches:

```sql
CREATE POLICY tenant_isolation ON eternyx_agent_tenant.records
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
```

`current_setting` is read with the missing-ok flag, so a session that never
set the claim matches no row. A missing claim is a denial, not a
default-allow. The `WITH CHECK` clause is what makes the write path refuse
too: a session that can read its own rows must not be able to write another
tenant's.

`planTenantIsolation` is the JavaScript side of the same contract. It refuses
a tenant without a uuid, a tenant whose slug is not a slug, and a duplicate
tenant id or slug, because normalisation would let two tenants share a name
and two tenants that share a name share a database. The plan states the
separation explicitly, including that it is *not* a dedicated schema per
tenant, so nobody has to infer it.

The candidate is a generated migration, `20260106000400_tenant_isolation.sql`,
with the usual `DROP SCHEMA ... CASCADE` rollback.

## The acceptance

`db/hosted-tenant-acceptance.sql` is the proof, and it runs inside a
transaction that rolls back. It creates a deliberately weak probe role that
can read and write the tenant table and nothing else, writes a row for each
of two tenants, and then asks the role to do the two things an application
does:

1. read its tenant's rows — it sees exactly one row, and the other tenant's
   row is invisible rather than missing;
2. write a row for another tenant — the write is refused by the policy, and
   the probe distinguishes a policy denial from a missing grant, because a
   grant failure would prove nothing about separation.

A session with no tenant claim sees nothing at all.

`scripts/rehearse-hosted-topology.mjs` runs the candidate and the acceptance
on a disposable local PostgreSQL, checks that no API role holds usage or a
table privilege on the tenant schema, and reports:

```
Hosted topology rehearsal passed: tenant separation proved on a disposable
PostgreSQL; hosted project not exercised
```

Without a local PostgreSQL binary it reports `skipped` rather than passing
silently, and the release gate records the check as skipped.

## Credential rotation and revocation

`openHostedKeyRing` is a durable credential store. It stores no secret: it
stores a digest of the token it issued, and the token is signed with a key
that never leaves the process. A read of the store file cannot recover a
credential.

- **Rotation is versioned.** Issuing the next version supersedes the
  previous one immediately, not when the old token would have expired, so a
  leaked credential cannot be used during a rotation window.
- **Revocation is immediate and permanent.** A revoked credential is refused
  forever, including a token that has not expired yet.
- **The failure modes are distinct.** A forged token, a superseded token, an
  expired token, a revoked token and an unknown credential each have their
  own reason, because an operator has to be able to tell them apart.
- **The history is hash chained.** Every issue, rotation and revocation is an
  entry in an append-only chain, and `verifyChain` recomputes it.

## The readiness report

`hostedReadinessReport` is the honest part. It names the checks, whether
each passed, and it separates the offline legs from the hosted one. The
hosted leg is reported as `unverified` unless the caller supplies a probe
that actually ran against a hosted project, and the report's
`hostedVerified` field is only ever true when such a probe exists.

That is the whole point: a rehearsal against a disposable PostgreSQL proves
the migration mechanics and the separation logic, and it proves nothing
about the hosted project. The report says so rather than being reassuring.

## Commands

```
npm run topology connection
npm run topology plan 11111111-1111-4111-8111-111111111111 acme
npm run topology rehearse
npm run topology report
npm run rehearse:topology
node --test test/hosted-topology.test.mjs
```

`ETERNYX_HOSTED_DATABASE_URL` and `ETERNYX_HOSTED_PROJECT_REF` configure the
connection. `ETERNYX_KEY_RING_PATH` and `ETERNYX_KEY_RING_KEY` configure the
credential ring.

## What this does not close

- No hosted project was contacted. The hosted deployment, the real API
  roles, the real JWT claims, the REST surface and the two-account hosted
  acceptance remain unverified.
- The tenant claim is read from a session setting. The hosted system has to
  set `app.tenant_id` from a verified principal before the session reaches
  the database, and that bridge is not built here.
- The credential ring governs the Agent's own credentials. It is not the
  hosted provider's credential, and revoking a ring credential does not
  revoke a database password.
- The separation is one policy over one table. A table added to the tenant
  schema without the policy would not be separated, and the preflight checks
  the count of forced tables and policies rather than proving that every
  future table is covered.
- The key ring stores a digest of a token, not a hash of a password. It is
  not a password store and it does not slow a guessing attack the way a
  memory-hard hash would.

See `docs/hosted-migration.md` for the migration mechanics and
`docs/blueprint-status.md` for the ordered acceptance work.
