# Tenant isolation under row level security

## What this is

Every hosted drill so far connected as the schema owner. The owner of a table
bypasses row level security unless the table forces it, and on the rehearsal
database the owner carries `rolbypassrls`, so the owner bypasses the policy
even where the table forces it. The release gate could describe the tenant
policy and could not prove it enforced anything.

`src/hosted-tenant-isolation-drill.mjs` closes that gap. It provisions two
tenants' rows as the owner, switches the session to the platform's own
`authenticated` role — which does not bypass row level security — and proves
the policy binds. Everything runs inside one transaction that is rolled back,
so the drill leaves no row and no grant behind.

## What it proves

Against a real hosted PostgreSQL 17.12 over `verify-full` TLS, on the reviewed
candidate policy in `db/hosted-tenant-candidate.sql`:

| Check | What it means |
|---|---|
| `ownTenantVisible` | a session claiming tenant A sees A's row |
| `otherTenantHidden` | another tenant's row is invisible, and is not missing either |
| `forgedWriteRefused` | a write for tenant B while claiming A is refused by the policy's WITH CHECK, with SQLSTATE `42501` |
| `crossTenantUpdateBlocked` | an update aimed at tenant B while claiming A touches no row |
| `noClaimDenied` | a session with no claim matches no row, so a missing claim is a denial and not a default-allow |
| `ownerBypassObserved` | the same claim read as the owner returns both rows — the negative control that shows the isolation comes from the role and not from the claim alone |

`hostedVerified` is true only when all six hold and the drill reached the
database.

## Running it

```
DATABASE_URL=postgresql://... npm run tenant:isolation
```

or as part of the suite and the gate, which pick up `DATABASE_URL` when it is
present:

```
npm run hosted:suite
npm run accept:release-local
```

## What this does not close

The tenant claim is set here by the operator, not derived from a signed token,
so this proves the policy enforces a claim and not that the claim is
trustworthy. This does not close:

- the identity question: deriving the claim from a verified token is proved
  only by the canonical hosted authentication acceptance, which needs the
  canonical project this sandbox cannot reach;
- the canonical-deployment question: the rehearsal database is a real hosted
  PostgreSQL and not the canonical project, so the policy under test is the
  reviewed candidate and not the deployed project's own policies;
- the grant question: the privileges the `authenticated` role needs are granted
  inside the rolled-back transaction, so the reviewed grant and the claim
  derivation are separate steps in production;
- the surface question: there is no API surface and no browser session here, so
  the request path a patient uses is not exercised;
- the production question: the release gate still reports
  `productionReady: false`.
