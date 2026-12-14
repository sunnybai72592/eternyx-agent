# The cross-host mandate partition drill

## What this is

The mandate host, the ledger and the escalation surface were each proved on
one machine. The ledger's arbitration was two callers in one process against
one SQLite file, which proves the contract and says nothing about what a host
does when the link to the arbiter is gone. A file lock cannot arbitrate between
machines, and a drill that injects the failure inside the client proves only
that the client handles the injection.

This drill cuts a real link, for the mandate:

- `src/mandate-authority.mjs` — the mandate ledger behind one HTTP surface on
  its own TCP port. It adds no arbitration rules; `claim`, `renew`, `release`,
  `reserveAction`, `settleAction`, `resolveAction` and `reap` are the ledger's
  own functions. Every caller must present a signed principal
  (`src/principal.mjs`): the authority verifies the HMAC token against an
  operator key it holds only the verification side of, the host id is the
  principal's subject, and a host-scoped call may only act as its own subject.
- `src/mandate-authority-client.mjs` — the ledger's surface over a socket. A
  transport failure becomes `MANDATE_AUTHORITY_UNREACHABLE`; a ledger refusal
  keeps the ledger's own code, so the host sees `FENCE_STALE`, `GRANT_DENIED`
  and `DUPLICATE_ACTION` exactly as it would locally. It presents its host's
  signed principal on every call.
- `src/mandate-partition-host.mjs` — a mandate host as a separate operating
  system process, with the remote client injected as its ledger.
- `src/partition-proxy.mjs` — the TCP proxy that forwards real bytes and can
  be severed, at which point every live connection dies and every new one is
  refused.

Two host processes share one supervisor store, so the mandate they arbitrate
is the same approved mandate and not two copies with different ids. Each host
reaches the authority through its own proxy, so one link can be cut without
touching the other.

## The sequence: exclusion and partition

1. Each host connects through its own socket with its own signed principal.
   A caller with no token and a caller holding host A's token but naming host
   B are both refused (`AUTHORITY_UNAUTHENTICATED`,
   `AUTHORITY_HOST_MISMATCH`) before the ledger is consulted, and a valid
   principal whose role lacks `mission.execute` is refused
   (`CAPABILITY_DENIED`).
2. Both ends are authenticated. The authority signs every response with an
   HMAC-SHA256 over the caller's fresh nonce, the HTTP status and the exact
   response body (`X-Authority-Signature`); each host verifies it before
   trusting a byte. A rogue server on another port that answers with a
   plausible body but cannot sign is refused with
   `MANDATE_AUTHORITY_UNVERIFIED`, and a request without a nonce is refused
   with `AUTHORITY_NONCE_REQUIRED`.
2. Host A acquires the only slot through its own socket, under fence 1.
3. Proxy A is severed. Host A can no longer reach the authority: its release
   and its reservation both fail with `MANDATE_AUTHORITY_UNREACHABLE`, a real
   transport failure and not an injected flag.
4. The grant expires while host A is cut off, which is the only safe reading
   of a host that cannot be reached.
5. Host B, on its own still-connected link, takes the slot under a strictly
   higher fence.
6. Proxy A is restored. Host A is still refused: its grant is gone and the
   authority answers `GRANT_DENIED`, so the partition did not let two hosts
   run the same mandate.
7. Host B runs one real cycle through the authority — the slot, the action
   reservation and the settlement are all over the socket — and the
   authority's hash chain over the whole sequence verifies.

## The sequence: duplicate action across two live hosts

A second phase keeps the link up and gives the mandate two slots:

1. Host A and host B each hold a slot and each have their own fence.
2. Both try to reserve the same derived action key.
3. Exactly one is allowed to reserve it; the other is refused with
   `DUPLICATE_ACTION`.
4. The reserving host settles it once, and the authority holds exactly one
   action.

## The evidence

```
npm run autonomy:partition
node src/mandate-partition-cli.mjs
```

The drill runs every time; there is nothing to gate, because it never reaches a
network outside this machine. It reports:

| | |
|---|---|
| the partition was cut | `mandateNetworkPartitionExercised: true` |
| every caller was a signed principal | `authenticatedPrincipal: true`, `observed.authentication.required: true` |
| a caller without a token was refused | `rejectedWithoutToken: true`, `AUTHORITY_UNAUTHENTICATED` |
| a host could not claim another host's identity | `rejectedCrossHost: true`, `AUTHORITY_HOST_MISMATCH` |
| a role without the execution capability was refused | `rejectedWithoutCapability: true`, `CAPABILITY_DENIED` |
| the authority signed every response | `authorityResponseSigned: true`, `clientVerifiesAuthority: true` |
| a rogue authority that could not sign was refused | `rogueAuthorityRefused: true`, `MANDATE_AUTHORITY_UNVERIFIED` |
| the cut-off host could not release or reserve | `hostA.releasedAfterSever: false`, `hostA.reservedAfterSever: false` |
| the takeover was a higher fence | `hostB.takeover: true`, `hostB.fence > hostA.fence` |
| the restored host was refused | `GRANT_DENIED` on its release and reservation |
| a duplicate action was refused across hosts | `duplicateActionPreventedAcrossHosts: true`, `duplicateRefused: true` |
| the record verifies | `chainValid: true` |

The honest flags are part of the report, not a comment beside it:

| Flag | Value | Meaning |
|---|---|---|
| `twoMachines` | `false` | the authority and both hosts are on one machine |
| `realRemoteHost` | `false` | "another network" is loopback |
| `hostedDatabase` | `false` | the authority is one process, not a hosted database |
| `authenticatedPrincipal` | `true` | the host id is a verified signed principal's subject |
| `authorityAuthenticated` | `true` | the authority verifies a signed principal on every call |
| `transportEncrypted` | `false` | the link is plaintext loopback; there is no TLS |
| `clientVerifiesAuthority` | `true` | the client verifies a per-response signature from the authority |

## What this does not close

The authority is one process on one machine, so "another host" is another
process on loopback and not another machine. Each host proves possession of a
per-host signed principal, so the host id is authenticated rather than named,
and each host verifies the authority's signature over a fresh nonce and the
exact response body, so both ends are authenticated and an impostor without
the key is refused. But the response key is symmetric and shared with the
hosts, so a host holding it could also sign as the authority; the socket is
plaintext loopback with no TLS, so the link is readable and a token read off
it can be replayed. A host's token and the response key are handed to its
process in the environment, which are bearer secrets. The clock is one clock,
so clock skew between hosts is not exercised. The proxy models a clean cut
and not packet loss, a half-open link or a partition that hangs. A partition
longer than the grant is indistinguishable from a dead host, so a slow host
loses its slot by design. The supervisor store is shared between the two
processes, not replicated, and its budget is still counted by one file; the
authority is not a hosted database and is not a replicated store.