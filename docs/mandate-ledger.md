# The shared mandate ledger

## What this is

One place where two hosts can find out who is running a mandate.

The autonomy supervisor (`src/autonomy-supervisor.mjs`) installs a mandate,
has it approved once, and then runs it unattended inside fixed bounds. That
is real autonomy, and it is autonomy on one host: the supervisor's entire
truth is one SQLite file. Two hosts running the same mandate would each
believe they owned it, each would count its own cycles against its own
budget, and the machine would carry the load of both.

`src/mandate-ledger.mjs` is that missing shared truth. It is the contract a
mandate needs and a plain lease does not have:

| property | what it means |
|---|---|
| slots | a mandate may permit several workers; the ledger arbitrates the slots inside the mandate, and the number of hosts running the mandate is the number the mandate allowed |
| fence | every acquisition takes a new fence; a host that was paused past its grant and comes back cannot renew, release or reserve, because the fence it holds is no longer the current one |
| derived action keys | every action carries a key derived from the mandate, the kind, the target and the body; two hosts that would do the same action cannot both do it |
| never retried | a reservation that was never settled stays reserved: the action may have happened, nobody knows, so the system does not guess and does not re-run it, and a human decides |

## The controls

### Slot exclusivity

`claim({mandateId, hostId, ttlMs})` hands out one of the mandate's slots. A
slot that is held by a live host is never handed to a second host, however
many hosts ask, and a claim that would exceed the mandate's own slot count is
refused with `MANDATE_SLOTS_EXHAUSTED` rather than silently widening the
mandate. The slot count is the mandate's bound, so the ledger cannot be used
to run more parallelism than a human approved.

### The fence

Every acquisition increments a monotonic fence. A holder of a stale fence is
refused with `FENCE_STALE`, and the refusal is not a warning: it is the
answer. A host that was paused past its grant, whose grant expired, whose
slot was taken over by another host, and which then comes back holding the
old fence cannot renew, cannot release and cannot reserve an action.

The fence is checked against the *current* holder of the slot, not against a
timestamp, so a slow host does not keep authority by being slow.

### Duplicate-action prevention

`reserveAction({mandateId, hostId, fence, kind, target, bodyHash})` derives
the action key itself:

```
deriveMandateActionKey({mandateId, kind, target, bodyHash})
```

The key is derived and never supplied, so a caller cannot choose to make two
different actions share a key, and cannot choose to make the same action look
like two. The reservation happens *before* the action runs. A second host
that would do the same action is refused with `DUPLICATE_ACTION` and the
reservation that holds it, so the answer is the same on every host.

A different body, a different target or a different kind is a different
action and is allowed.

### An ambiguous action is never retried

`settleAction` records the result of an action that ran. A reservation that
was never settled may or may not have taken effect, so it stays reserved.
The second attempt at the same action is refused, and `resolveAction` is the
only way out: a human decides `settled` or `abandoned`, and the decision is
written to the chain. The system does not guess.

### Expiry is explicit

A grant has an expiry, and expiry is a recorded function, not a side effect:
`reap()` releases the grants that ran out and writes a `grant.expired` event
for each. A claim also expires the stale grants of the mandate it is
claiming, so the ledger cannot be blocked forever by a host that died
holding a slot.

### The chain

Every event — a host registering, a mandate being installed, a grant being
acquired, renewed, expired or released, an action being reserved, duplicated,
settled or resolved — is appended to a hash-chained event log with
append-only triggers. `verify()` recomputes the chain and fails closed at the
first break. The database also carries a `application_id` of `1163152790` and
a schema version, so a foreign database is refused rather than adopted.

## What this does not close

* **The ledger is one file on one host.** The two "hosts" in the acceptance
  suite are two callers on one machine. Two real machines still cannot share
  this file, and a network partition is not exercised.
* **The host identity is a label, not an authenticated principal.** A host
  that can name itself can claim a slot. What stops two claimants is the
  exclusivity of the slot, not the honesty of the name. There is no key, no
  signature and no revocation.
* **A grant is a promise about a slot, not a proof of life.** Liveness is
  decided by expiry, so an alive but slow host loses its grant anyway, and
  the takeover is safe only because of the fence.
* **The ledger does not run the work.** It says who may run a mandate, not
  whether the holder would honour the mandate's bounds, its tools or its
  budget. Those remain the supervisor's, and the supervisor is not yet
  wired to the ledger.
* **There is no hosted candidate yet.** The local file is a rehearsal of the
  contract, not a distributed lock, and `hostedVerified` is false.
* **No escalation channel.** A mission that leaves its mandate is recorded
  here, but nothing yet carries that record to a human.

## Running it

```
npm run accept:mandate-ledger
node src/mandate-ledger-acceptance-cli.mjs catalog
```

The acceptance suite (`src/mandate-ledger-acceptance.mjs`) has eleven
stages, each a measurement rather than a restatement of a policy: the
ledger is locked by default, two hosts register, a mandate is installed with
a fixed slot count, a slot is held by one host at a time, the fence
increases on every acquisition, a host that was paused past its grant is
fenced out, two hosts cannot both do the same action, an action that was
never settled is never run again, the ledger refuses what it must, the chain
still verifies after the contention, and the report names what was and was
not exercised.

The report says `crossHostArbitrationExercised: true`,
`networkPartitionExercised: false`, `authenticatedHostIdentity: false`,
`hostedVerified: false` and `modelCalls: 0`.
