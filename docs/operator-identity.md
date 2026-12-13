# The operator identity

## What this is

Every surface that a person has to touch eventually asks the same question:
is this the operator? The answer until now was a single shared secret, held in
memory, compared in constant time, and nowhere else. That is a real capability
check and it is not an identity. The secret is not attributable to a person, it
cannot be rotated without tearing the surface open, and it cannot be revoked at
all — a leaked operator key stays usable until the process stops.

`src/operator-identity.mjs` is the identity that closes those three gaps. It is
a durable store of issued identities, each with a signed token and a hash-chained
history.

## The lifecycle

| | |
|---|---|
| issue | a token is returned once and only its digest is stored |
| rotate | the version increments and the previous token stops working immediately |
| revoke | the identity is refused forever, including a token that has not expired |
| verify | the signature is checked before the store is consulted |

Rotation is versioned and immediate: the previous version stops working the
moment the next one is issued, not when the old token happens to expire, so a
token that leaked cannot be used during a rotation window either. Revocation is
durable and immediate: it is in the store, so it survives a restart, and a
revoked identity is refused forever.

The failure modes are distinct, because an operator has to be able to tell a
forged token from a superseded one, an expired one, a revoked one and an
unknown one:

| Code | When |
|---|---|
| `OPERATOR_IDENTITY_MALFORMED` | the token is not a well-formed identity token |
| `OPERATOR_IDENTITY_SIGNATURE_INVALID` | the signature does not match the identity it names |
| `OPERATOR_IDENTITY_NOT_FOUND` | the identity is not in this store |
| `OPERATOR_IDENTITY_SUPERSEDED` | a newer version has been issued |
| `OPERATOR_IDENTITY_EXPIRED` | the identity's own deadline has passed |
| `OPERATOR_IDENTITY_REVOKED` | the identity was revoked |
| `OPERATOR_IDENTITY_SCOPE_DENIED` | the store belongs to another scope |

The signature is checked before the store is consulted, so a forged token is
refused without revealing whether the identity it names exists.

## In the escalation surface

The surface can be opened with an identity store instead of a shared key:

```js
openEscalationSurface(path, { mode: 'local-rehearsal', scope, identity })
```

A decision then requires a token the store vouches for, and the actor recorded
on the chain is the identity the store named, not a label the caller supplied.
A caller who presents a valid token but names somebody else is refused with
`ESCALATION_OPERATOR_IDENTITY_MISMATCH`, so a valid credential cannot be used
to attribute a decision to a person who did not make it. The evidence reports
`operatorIdentityAttributed: true` when an identity was used, and
`operatorKeyHeld` continues to describe the shared-key path.

## What this does not close

An identity proves that a holder of a secret decided, not who they were. This
store is one local SQLite file on one machine with a local key, and it does not
close:

- the authentication question: there is no second factor, no per-person
  credential and no attestation by anything outside this process;
- the key-material question: rotation is immediate because the store says so,
  and a compromise of the store's signing key is not detected here;
- the distribution question: revocation is only as fast as the store, so an
  identity revoked here may still be accepted anywhere else that was given the
  same token;
- the transport question: the token is a bearer secret and must not travel
  over a channel it can be read from;
- the production question: the release gate still reports
  `productionReady: false`.
