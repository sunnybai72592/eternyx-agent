# API-role isolation for the Agent schemas

## What this is

The lease and supervised tables are forced-row-level-security with no policy,
and their functions are `SECURITY INVOKER`. That is deliberate and it is the
right posture: the tables are reached by the Agent server and never by the
public REST surface, so there is no policy for a browser session to satisfy
because a browser session has no way in at all. The row level security is a
second wall, not the first.

`src/hosted-api-isolation-drill.mjs` proves the first wall. For every Agent
schema it checks that the three platform API roles — `anon`, `authenticated`
and `service_role` — have no `USAGE` on the schema, no table privilege and no
function-execute privilege, and then it proves the refusal at runtime: a
session switched to `authenticated` is told `permission denied for schema`, with
SQLSTATE `42501`, when it tries to read the schema. The positive control is that
the server role the Agent runs as can read every schema, so a clean audit is not
the audit of an empty or broken database.

`service_role` is the role that most needs to have no schema access at all,
because it bypasses row level security. Proving it cannot reach the Agent
schemas is stronger than proving a policy filters its rows.

## What it proves

Against the canonical project, for all four Agent schemas
(`eternyx_agent_account`, `eternyx_agent_lease`, `eternyx_agent_supervised`,
`eternyx_agent_tenant`):

| Check | What it means |
|---|---|
| `noSchemaUsageForApiRoles` | no API role holds `USAGE` on any Agent schema |
| `noTableGrantsForApiRoles` | no API role holds a table privilege in any Agent schema |
| `noFunctionGrantsForApiRoles` | no API role holds a function-execute privilege in any Agent schema |
| `runtimeRefusalProven` | a session switched to `authenticated` is refused with SQLSTATE `42501` on every schema |
| `serverRoleReachesSchemas` | the server role the Agent runs as can read every schema — the positive control |

## Running it

```
SUPABASE_DATABASE_URL_POOLED=postgresql://... npm run isolation:drill -- --canonical
DATABASE_URL=postgresql://... npm run isolation:drill
```

It is also a leg in the release gate, `no-api-role-can-reach-the-agent-schemas`,
and its flag `apiRoleIsolationVerified` feeds the readiness verdict.

## What this does not close

It proves the database refuses the API roles and not that the HTTP surface has
no route, so the platform's PostgREST layer is not exercised here. This does not
close:

- the migration question: it does not prove a future migration will not grant an
  API role access, which is why the grant audit is a gate leg and not a one-time
  check;
- the surface question: a database refusal is not the same as an absent HTTP
  route, though it is the guarantee that a route, if one existed, could not read
  a row;
- the production question: the release gate still reports `productionReady:
  false` for the two infrastructure conditions it cannot exercise.
