# One surface for every action that leaves the machine

Phase AB reconciled the EMEA/AMER invoice register through eight reviewed
steps and had an independent adjudicator decide whether the business outcome
was real. It also proved that the system could do that *without touching
anything outside the machine*: the stage was named
`no-external-action-and-no-hosted-model`, `externalActions` was false, and it
was false because nothing outside this machine was touched.

That is the right way to prove a thing that touches nothing, and it is the
wrong way to find out that the path works. The first time this system
publishes a reconciliation to an origin, the acceptance for that path should
already exist, and it should already be adversarial — because a first attempt
at egress is a first attempt at every mistake egress makes: an origin that was
never allowlisted, a path that was never reviewed, a credential that was
never bound, a loop that never stopped, a retry that became a second write.

Phase AE puts every action that leaves the machine behind one contract.

## The contract

`src/external-action.mjs` owns it. The connector transport, the execution
runtime and the browser runtime each had their own shape, their own review
gate and their own idea of what was allowed; a system with three egress paths
and no shared contract for them has three chances to get the fourth wrong.

Every action through the surface carries the same three things:

- **a derived idempotency key**, so a retry cannot become a second write;
- **a receipt**, so the operator can see what was actually done;
- **an audit entry**, so the record exists even when the caller does not.

The key is derived, never supplied. `deriveActionKey` hashes the scope, the
origin, the method, the path and the hash of the body, so the caller cannot
choose to make two different actions share a key, and cannot choose to make
one action look like two. The scope is part of it, so one tenant's action can
never replay another's.

The receipt is one schema, whatever produced the action:
`eternyx-external-action-receipt-v1`. It carries the key, the origin, the
method, the path, the identifier of the credential that was used, the status,
the hash of the response, the result hash and — when the response was
admitted — the payload. `isExternalActionReceipt` is the shape check the
release gate uses to prove that an action carries what it is supposed to
carry.

The audit entry names the action, the origin and the key. It never names the
credential.

## The controls around it

**An allowlist of origins.** Every origin is declared by the operator with
its host, its paths, its methods, the credential it is bound to and the rate
limit it obeys. A path that was not declared is refused, and the match is
exact: a declared `/ledger` does not reach `/ledger/secrets`. A prefix match
would let a path nobody reviewed become reachable through a path somebody
did.

**A rate limit.** Every origin has one, and it is not optional: an origin
without a limit is refused at configuration time. The limit is a fixed window
per origin and it is consumed by the *request*, not by the review, so an
operator who reviews twenty actions does not spend twenty requests. A refusal
costs nothing: the review stays pending and can be executed later.

**A credential binding.** The origin names a credential by identifier. The
secret is held in `src/credential-store.mjs`, sealed at rest with AES-256-GCM
under a key derived from the operator's key material, the scope and the
credential's own identifier, so a sealed credential cannot be moved to another
identity by copying the file, and a tampered credential is refused rather
than decrypted into garbage. The secret is resolved at the moment of use and
is attached to the request and to nothing else: not to the manifest, not to
the review hash a human approves, not to the audit entry, not to the receipt,
not to a log line.

**A review gate.** Preparation and execution are separate. `prepare` returns
a manifest and a review hash; the manifest carries the *hash* of the body and
not the body, so what the reviewer approves is a commitment to the exact bytes
that will go out. `execute` requires the review hash and the phrase
`APPROVE <hash>`. A wrong hash and a wrong phrase are both refused.

**A gate hook.** A caller that must hold a verified outcome before it acts
says so, and the surface refuses to *prepare* the action while the answer is
no. The surface enforces that the gate was consulted and not that the gate
was right; the gate is the caller's own code.

**Egress is denied by default.** The surface is `locked` unless it is told
otherwise. In rehearsal mode a public origin is refused outright — the point
of the rehearsal is that the surface is exercised without the world. Public
egress needs an egress review, `https`, and a bound credential, because a
public origin carrying a secret in plaintext is not a feature, it is a
disclosure.

**The response is screened.** The answer of an origin is outside the trust
root the moment it arrives, and it is fresh, specific and aimed at whatever
asked the question. It goes through the guard before it can be shown to a
model. A withheld response is carried as a hash and a reason, not as text:
a receipt that carried the withheld bytes would put the injection back on the
path the screening just closed.

## The surface is a registered model boundary

A path that shows content to a model without declaring itself is exactly the
kind of thing the boundary registry exists to catch, so the surface declares
itself:

```js
export const MODEL_BOUNDARY = Object.freeze({
  id: 'external-action.response',
  kind: 'external action response',
  screening: 'guarded-context',
  delegates: null,
  note: '...'
});
```

`src/model-boundary.mjs` probes it with the same two records every boundary
gets: a hostile one and an ordinary one. The boundary passes only when the
hostile record is withheld *and* the ordinary record still gets through, so
the surface cannot pass by refusing to work.

## The acceptance

`src/external-business-acceptance.mjs` runs the same reviewed mission, under
the same supervisor, judged by the same independent adjudicator over the same
reviewed register — with one external action added. Twelve stages:

1. the mission is reviewed before it runs;
2. the mission runs and the independent adjudicator decides (`verified`, 4 of
   4 criteria);
3. the verified outcome is published to the declared origin, with the
   credential attached, and the receipt carries the key;
4. every external action is on the audit chain, and the credential is in
   neither the receipt nor the audit;
5. an origin that was not declared is refused;
6. a path that was not allowlisted is refused;
7. an action that was not approved is refused, and nothing was sent;
8. a repeated action returns the first receipt and issues no second request;
9. the rate limit refuses the action that exceeds it, and the refusal costs no
   request;
10. an action whose credential cannot be resolved is refused;
11. the drift control: a mission over a register that disagrees with the
    reviewed one is judged `not_verified`, and the outcome that is standing
    when the gate is consulted is the drifted one, so it is not published;
12. the report names what was and was not exercised.

The identity that publishes is not the identity that runs the mission. The
`operator` role may read a connection but not write one, so the publication
is made by a `manager` token: the capability comes from the role and never
from the caller, and the surface refuses the action outright when the role
does not carry it.

## Two defects this slice found in the code it inherited

**The connector transport never sent the body.** `run.manifest.body` was
never assigned, so every `POST` through the connector went out empty and the
origin received a write with no content. The existing tests never inspected
the outgoing body, so nothing noticed. The body is now held apart from the
manifest — the manifest commits to its hash — and the test
`the reviewed body is the body that is sent` would have caught it.

**The connector transport matched paths by prefix.** A declared
`/api/values` also reached `/api/values/secret`. Both surfaces now match
exactly.

## Running it

```
node -e "import('./src/external-business-acceptance.mjs').then(m=>m.acceptExternalBusinessMissionEndToEnd({}).then(r=>console.log(r.state)))"
npm test
```

## What this does not close

- The transport is a fixture. The origin is a function that returns a canned
  response, so nothing left this machine and no real origin was contacted.
  `networkUsed` is false in the report and it is false because it is true.
- The rate limit is per origin and per surface instance. It is not a limit on
  the origin's capacity and it is not a limit on another surface's use of the
  same origin. A limit that has to survive a restart has to live somewhere
  else.
- The gate hook is supplied by the caller, so the surface enforces that the
  gate was consulted and not that the gate was right. The gate in the
  acceptance reads the current adjudicated outcome; a caller that wires it to
  something else gets a surface that faithfully does what it was told.
- The credential store is a local file with a local key. An attacker who has
  both the file and the key material has the credentials. Sealing at rest is
  worth doing and is not the same as a secrets manager, and it is not a
  defence against a compromised process, which can ask the store for the
  secret and receive it.
- The surface constrains what an action may be, not what the origin does with
  it. A reviewed request to an allowlisted origin is still a request an origin
  can answer with anything, and the screening catches an instruction aimed at
  the model, not a lie.
- The screening is a set of patterns. A sufficiently indirect injection in an
  origin's answer is not caught by it, and nothing here claims it is.
- The surface is not yet the only way out. The connector transport, the
  execution runtime and the browser runtime still exist and still have their
  own egress paths; this slice gives them a shared contract to move onto and
  does not move them.
- The action does not run inside the mission. The supervisor runs core tools
  only, so the publication is performed by the acceptance and not by a
  mission task; making an external action a first-class task of a mission
  graph is the next thing to build, and it is not built here.
- The business truth is still local code on the machine that made the claim.
