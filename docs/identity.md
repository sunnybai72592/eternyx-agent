# Identity

The preview's identity was one row in one file, and its sessions were keys in
a map inside one process. An account that vanished when the file was deleted
and a session that vanished when the process stopped is not an identity system;
it is a cache that happens to look like one.

This is the identity system that replaced it: accounts, sessions and password
resets in a real hosted PostgreSQL, reached through the Agent's own wire
client, with one interface that both the hosted store and the local rehearsal
store speak.

## What it is

There is one interface, and two implementations of it:

| Module | What it is | Where the state lives |
| --- | --- | --- |
| `src/hosted-identity-service.mjs` | The hosted store. Accounts, sessions and resets in PostgreSQL. | A real database |
| `src/local-identity-service.mjs` | The rehearsal store, for a sandbox that needs a store it can wipe without a network. | One SQLite file and one process |

The interface, in both implementations, and every method is a promise so that
the two are interchangeable:

```
register({email,password,displayName})  -> the account
authenticate({email,password})          -> the account
profile(id) / setProfile / setSettings  -> the account
remove(id)                              -> true
total()                                 -> a count
openSession(account)                    -> {token, account}
session(token)                          -> {token, account} or null
revokeSession(token)                    -> whether it was live
revokeSessionsFor(accountId)            -> how many were revoked
requestPasswordReset({email})           -> {state, token}
completePasswordReset({token,password}) -> the account
```

`src/preview-runtime.mjs` asks for an identity service and does not know
which one it got. The runtime never touches a password, a salt or a digest:
it asks the identity to register, to authenticate, to open a session and to
revoke one, and it holds a session token and nothing else.

## The rules the store keeps

- **A password is never stored, never logged and never compared in the
  clear.** `src/password-hashing.mjs` is the one implementation: a 16-byte
  salt, scrypt (N=16384, r=8, p=1), a 64-byte digest, and a constant-time
  comparison. The local store and the hosted store both use it, so they
  cannot drift apart in how they treat a secret.
- **A session token is stored as its SHA-256 digest.** A database that leaks
  hands over digests, not live sessions. The row carries an expiry and a
  revocation stamp, and the database compares its own clock, so an expired or
  a revoked session is not a session.
- **Signing out everywhere is one statement.** `revoke_all_sessions` writes
  the revocation stamp for every live session of that account, so no session
  can be missed by a loop that did not see every row.
- **A password reset is one-use.** The token is stored as its digest, it
  expires, and it is spent by the same statement that reads it, so two
  concurrent attempts cannot both win. A spent reset revokes every session of
  that account.
- **A reset request does not say whether an account exists.** The answer is
  `accepted` either way, so the route cannot be used to discover who has an
  account.
- **The reset token does not come back to the caller.** It goes to a delivery
  channel. A caller that was handed the token would hand it to whoever asked,
  and a reset token that reaches the wrong person is a reset for the wrong
  person.

## The schema

`db/identity-candidate.sql` is the reviewed candidate. It is a first-class
hosted migration now: `scripts/build-hosted-migration.mjs` generates
`supabase/migrations/20260106000500_agent_identity.sql` and its rollback from
it, alongside the other Agent schemas.

Three tables in the private schema `eternyx_agent_identity`:

- `accounts` — the email is the login and it is unique, the password is a
  salt and a digest, and the profile is the display name, the theme and the
  accent.
- `sessions` — the token hash, the account it belongs to, the expiry and the
  revocation stamp.
- `password_resets` — the token hash, the account, the expiry and the used
  stamp.

Three functions: `live_session`, `revoke_all_sessions` and `spend_reset`.

No API role holds usage on the schema and no API role holds a privilege on a
table in it. The role revokes are written so that they are safe on a database
whose roles are not the platform's: on a managed PostgreSQL that has no
`anon` or `authenticated` role, the block does nothing rather than failing
the migration. The privacy property does not depend on those roles existing.

## The proof

`src/hosted-identity-drill.mjs` opens the hosted store against a real
PostgreSQL and drives the whole lifecycle through it. The negative controls
are the point: a drill that only shows the happy path proves nothing about
the refusals.

- an account is registered, and the wrong password is refused;
- a session is opened, the connection that made it is closed, a new one is
  opened, and the session is still live — the state is in the database, not in
  a process;
- a reset is issued and spent once, the second attempt with the same token is
  refused, the old password stops working, the new one works, and every
  session of that account is revoked by the reset;
- signing out everywhere revokes every session, and the sessions stop
  resolving;
- the account is deleted, and its sessions go with it.

The drill leaves the database as it found it: the account row goes by the
cascade, and a schema the drill created is dropped again. The credential never
reaches an argument, a log line or a report.

Run it with:

```
npm run hosted:identity:rehearsal     # the managed rehearsal database
npm run hosted:identity:supabase      # the canonical project
```

The operator's credentials are read from the process environment, and from the
repository's gitignored `.env` file when they are not already exported
(`src/operator-environment.mjs`). A value already in the environment is never
overwritten, and no value is ever printed.

The release gate proves the same thing in the leg
`the-identity-system-runs-on-a-real-database`. Without a hosted connection the
leg is skipped with the reason `NO_HOSTED_CONNECTION` and never passed. The
leg reads the connection from the process environment and, when it is not
already exported, from the repository's gitignored `.env` file — the same
operator-environment rule the other hosted legs follow. The credential is
never printed and never becomes an argument.

The offline half lives in `test/identity-service.test.mjs`: the hashing rules,
the refusals of the local store, and the mapping between the identity's
intent and the statements the hosted store sends — including that no password
and no session token ever appears in a statement or a bound parameter.

## The routes

`src/preview-runtime.mjs` exposes:

- `POST /api/account/register`, `/api/account/sign-in` — the account and a
  session token.
- `POST /api/account/sign-out` — this session.
- `POST /api/account/sign-out-everywhere` — every session of the account.
- `POST /api/account/delete` — the account, with the password confirmed.
- `POST /api/account/profile` — the display name, the theme and the accent.
- `POST /api/account/password-reset` — asks for a reset. The answer never says
  whether an account exists.
- `POST /api/account/password-reset/confirm` — spends a reset token and sets
  a new password.

## What this does not close

- **This is a store, not a provider.** There is no email confirmation, no
  recovery channel, no multi-factor step and no federated sign-in. The reset
  token has to reach a person by some other means, and the local rehearsal
  store refuses a reset outright rather than offering one that never arrives.
- **The sessions are revocable and expiring, not federated.** They do not
  survive a change of deployment in a way a person can feel, and there is no
  device list to revoke.
- **scrypt with these parameters is a deliberate choice, not a certificate.**
  A host that does not have the memory to run it can be denied service by a
  login attempt, and there is no pepper held outside the database, so a
  database that leaks also leaks the input to the offline attack.
- **The hosted store was proved against the rehearsal database.** It is the
  managed development database, not the canonical project, unless the operator
  names the canonical one explicitly.
- **The transport in front of the service is a separate gate.** The
  connection to the database is encrypted and verified, but the connection
  between a browser and the service is P5 and is still open.
- **The rest of the preview's working state is still local.** The agent's
  threads, its memories and the mission ledger now live in a hosted database —
  that is P3, and it closed on the state rather than on the product — but the
  preview's own runtime state is still local files on one machine.
- **`productionReady` is still false.** The release gate says so, and this
  gate does not change that verdict: it closes the identity question, not the
  production question.
