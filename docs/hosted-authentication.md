# Hosted authentication, bound to a real identity

The hosted acceptance scripts referenced two owner ids,
`10000000-0000-0000-0000-000000000001` and
`10000000-0000-0000-0000-000000000002`. On the canonical project those ids
are foreign keys into the platform's own user table, so the fixture that
inserted them could never satisfy them, and the hosted acceptance failed for
a reason that had nothing to do with the Agent: it had no identity to be
about. An acceptance that runs against an identity no account holds proves
the policy logic and nothing else.

`src/hosted-authentication.mjs` closes that gap for the authentication layer.
It provisions two real identities in the platform's user table, signs one of
them in through the platform's own authentication API with the publishable
key, validates the returned token with the existing identity gateway, and
then proves that the platform's row level security binds to that signed
identity: the owner sees its own profile, another owner's profile is
invisible and cannot be written, and a session without claims sees nothing.
`db/supervised-acceptance.sql` then runs against the real owners instead of
against a fixture.

## The negative controls are the point

A test that cannot fail is not a test. Four things have to be refused, and
each of them is refused by the thing that should refuse it, not by the
harness:

- the platform refuses a wrong password, with its own error, before any of
  the Agent's code sees the answer;
- the identity gateway refuses a token whose claims were altered after it
  was issued;
- the platform's policy refuses a write that names another owner, and the
  refusal is an insufficient privilege rather than a missing grant;
- the platform's policy refuses everything to a session whose claims were
  emptied, so a missing identity is a denial and not a default allow.

## What the platform actually reads

The first run against the canonical project failed with a five hundred and
the message "database error querying schema", for an account that was
correct in every visible way. The cause was found by reading the platform
service's own row scan rather than by guessing: the token columns of the
user table, among them `confirmation_token`, `recovery_token`,
`email_change_token_new` and `email_change`, are read into plain strings, and
a null in any one of them fails the scan of the whole row. An account with
a null token column is therefore not an account with a wrong password; it is
an account the platform cannot read at all.

The fixture therefore writes every column the platform reads, and writes the
token columns as empty strings. `PLATFORM_STRING_COLUMNS` in
`src/hosted-authentication.mjs` names them, and the release gate checks that
the provisioning statement still names all of them.

## What was actually proven

On the canonical project `devnstkszrtftfvcunwo`, over the pooled route and a
verified TLS channel:

- the sign-in was accepted by the platform and the token was accepted by the
  identity gateway, and the owner id in the token was the owner id that was
  provisioned;
- the wrong password was refused by the platform;
- the tampered token was refused by the gateway;
- the platform's own policies gave the signed owner its own profile, hid the
  other owner's profile, refused a forged write, and refused everything to an
  unclaimed session;
- `db/supervised-acceptance.sql` passed against the real owners.

The identities are removed when the run ends, in a `finally` block, so the
project is left as it was found.

The release gate records the offline half of this as
`hosted-authentication-path-is-guarded-and-honest`, and
`test/hosted-authentication.test.mjs` holds the fixture, the acceptance
script and the refusals in place.

## What this does not close

- The identities are provisioned directly in the platform's user table, not
  through the signup endpoint. The signup path, the confirmation email, the
  password reset path and the recovery path are therefore still unproven on
  this project, and the email send limit on the project is a standing
  obstacle to proving them until the project has a verified sender.
- Only the password grant was exercised. The refresh token rotation, the
  session revocation and the multi-factor paths are unproven, and the
  acceptance deletes its sessions with its identities rather than proving
  that a revoked session stops working.
- The Agent's runtime still does not talk to the database. The supervised
  runtime runs against the local SQLite store, and the hosted lease is a
  rehearsal of the Postgres lease semantics rather than a client of a live
  one. This work proves that a real identity binds to the real policies; it
  does not make the runtime hosted.
- The release gate runs offline and cannot reach the canonical project, so
  the gate proves the shape of the path and its refusals, and the evidence
  that the platform was exercised lives in the release record. A future run
  of the gate must not be read as a claim that the platform was exercised.
- The identities were provisioned with the database credential. The project
  has no key management, no service role in the Agent's own hands, and no
  separation between the identity that provisions a fixture and the identity
  that uses it.
- The acceptance was run once, against one project, in one region. It is not
  a soak test and it says nothing about the platform's behaviour under load,
  under rate limiting, or during an outage.
