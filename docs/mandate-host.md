# The mandate host

Three components in this system were each correct on their own, and none of them were joined.

The **supervisor** in `src/autonomy-supervisor.mjs` installs a mandate, has it approved once, and then runs it unattended inside fixed bounds. That is real autonomy — and its entire truth is one SQLite file on one host. Two hosts running the same mandate would each believe they owned it, each would count its own cycles against its own budget, and the machine would carry the load of both.

The **ledger** in `src/mandate-ledger.mjs` arbitrates who may run a mandate. It has slots, fences and derived action keys — but nothing was running the work through it, so the fences and the keys were properties of a database rather than of a running system.

The **escalation surface** in `src/escalation-surface.mjs` carries a mandate leaving its mandate to a human — but nothing was raising into it, so the queue stayed empty.

`src/mandate-host.mjs` is the join. It is the thing that actually runs.

## The shape of the join

### One host, one identity, one fence

The host registers itself in the ledger, and every action it takes is bound to the slot it holds and the fence it took with it.

### One mandate, in two stores, from the same bytes

The mandate is installed in the supervisor and in the ledger from the same approval. The ledger's `manifestHash` is the supervisor's `reviewHash` — the hash of the exact body the human approved. The supervisor's UUID is the ledger's mandate id, and the human-approved label inside the mandate is its human-facing name.

Installing the same mandate with a different manifest is refused with `MANDATE_CONFLICT` rather than silently replacing the first.

### A cycle is gated by the fence

Before any work item runs, the host reserves an action in the ledger under its current fence. If the fence is stale, the host does not run the work: it is fenced out, it releases the slot, and it escalates. **It never runs an action with a fence the ledger has moved past.**

The reservation happens *before* the action, so a second host that would do the same work is refused with the same derived key. The settlement happens *after*, so an action whose outcome is unknown stays reserved and is never retried.

### A suspension is a release and an escalation

When the supervisor suspends, the host releases its slot so another host can take over immediately, and it raises the escalation. A released slot with nobody told is a mandate that silently stopped.

The same is true of a refused cycle: the reason is mapped to an escalation when it is one the surface knows, and the slot is released.

## Using it

```
npm run accept:mandate-host
node src/mandate-host-acceptance-cli.mjs run
node src/mandate-host-acceptance-cli.mjs catalog
npm run autonomy:partition        # two host processes, a remote authority, a real cut
```

## Evidence

- `src/mandate-host-acceptance.mjs` — 10 stages, all passing. It measures the joins, not the parts: the approved mandate lands in the ledger with the same manifest hash; acquiring a slot returns a fence; every action is reserved under the fence before it runs and settled after; a second host holding its own slot is refused the same work with `DUPLICATE_ACTION`; a fenced-out host is refused with `FENCE_STALE`; a suspension releases the slot and escalates with `TOOL_NOT_AUTHORIZED`; an unknown outcome stays reserved, escalates as `ACTION_UNCERTAIN` and is still not retried; all three chains verify; the host refuses to run without a slot.
- `test/mandate-host.test.mjs` — 14 tests, all passing.
- `src/mandate-partition-drill.mjs` — two host processes, two proxies, one mandate authority, one severed link and one duplicate-action phase, all passing. Each host presents a signed principal and the authority refuses an anonymous caller, another host's identity and a role without the execution capability; the authority signs every response and a rogue server that cannot sign is refused. It is honest that the two hosts are two processes on one machine and that the link is plaintext.
- Release gate legs `the-supervisor-the-ledger-and-the-escalation-surface-are-one-system-when-a-mandate-runs` and `the-mandate-arbitrates-across-two-host-processes-and-a-real-partition`.

## What this does not close

- **The acceptance runs in one process.** The two hosts in `src/mandate-host-acceptance.mjs` are two instances in one process and it does not cut a link. The host's ledger is injectable, so the same host code can run against `src/mandate-authority-client.mjs`; `src/mandate-partition-drill.mjs` runs two host processes through separate proxies against that authority and cuts one link for real. The supervisor store and the escalation surface are still local SQLite files, and the authority is one process on loopback, not a hosted or replicated database.
- **The host id is an authenticated principal only when it is given one.** In the acceptance the hosts are one process and the ledger is local, so the id is a label there. In `src/mandate-partition-drill.mjs` each host process presents a signed principal (`src/principal.mjs`), the authority verifies it against an operator key, and a host-scoped call may only name its own subject; a caller with no token or with another host's token is refused. The authority also signs every response over a fresh nonce and the host verifies it, so an impostor server is refused too; the socket is still plaintext loopback with no TLS, the response key is symmetric, and a token read off the link can be replayed.
- **No external channel is contacted.** The escalation transport is a local outbox and the evidence says so.
- **A resumed mandate trusts the operator key and the local ledger.** `resume` refuses without a resolved escalation and refuses while any action's outcome is unknown, then re-acquires a slot under a new fence. It is bounded and it grants no new budget, but it does not itself prove the operator is who the key says, and it treats the local ledger as the whole truth.
- **The work-item action kind is coarse.** Everything the host runs is reserved as `execute`. A host that needs to distinguish a read from an external transaction uses the ledger directly.
- **The scheduler, the source and the executor are injected.** The host joins the three systems around them; it does not decide what the work is.
- **No model was called** (`modelCalls: 0`), and **no hosted candidate was run** (`hostedVerified: false`).
