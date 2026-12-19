# Hosted personal memory

The local memory (`src/muse/memory.mjs`) is one SQLite file on one machine. It
works, and it is honest about what it is — but it stops at the edge of the
machine. A second host finds nothing there, and the agent that is meant to
remember a person across sessions has to be the same process that wrote the
memory down.

This page is about the hosted plane that keeps a person's memory where two
hosts can both reach it, and about the drill that proves a second, independent
process reads back exactly what the first one wrote.

* `src/muse/memory-chain.mjs` — the canonical body, the hash rule and the
  stems, shared with the local store so the two memories cannot drift apart.
* `src/muse/hosted-memory-store.mjs` — the hosted store.
* `src/muse/memory-host.mjs` — one host, running as its own process.
* `src/hosted-memory-drill.mjs` — the drill, against a real database.
* `src/hosted-memory-cli.mjs` — the operator entry point.
* `db/memory-candidate.sql` — the reviewed memory schema.
* `supabase/migrations/20260106000900_agent_memory.sql` — the hosted migration
  generated from it, and its manual rollback beside it.
* `test/hosted-memory.test.mjs` — the offline half.

## Two kinds of record

The memory holds two different kinds of thing, and the difference matters:

* a **profile** — the current facts about the user ("timezone =
  Asia/Kolkata"). A profile is mutable by nature: a fact changes, so it is
  stored as a current value with its source and its update time. It is bounded
  at 64 facts.
* an **episodes** chain — what a past run actually did. Episodes are
  append-only and hash-chained, so recall is a claim about a record rather
  than a paraphrase. The chain is bounded at 512 episodes.

The canonical body of an episode, the hash rule and the stem rule are shared
with the local store, in `src/muse/memory-chain.mjs`. An episode written here
verifies under the local store's rule too, and the hosted memory and the local
memory are therefore one memory with two places to keep it — not two memories
that happen to look alike.

## The account is bound, not passed

The store is created *for* one account:

```js
const memories = createHostedMemoryStore({ client, accountId: account.id });
```

The account is bound to the store at creation and is not a parameter of any
call. A memory belongs to a *person*, not to a tenant: two accounts in the
same tenant do not share a profile, and one account's episode is not
another's to read. The caller chooses the scope of the thread; it does not
choose whose memory it is reading. This is the same rule the identity plane
follows — the account comes from the session, not from the caller.

A store without a usable account is refused at construction with
`INVALID_MEMORY_ACCOUNT`, and a scope without an actor and a tenant is
refused with `INVALID_MEMORY_SCOPE`.

## Ordered, contiguous, chained

An episode takes the next sequence number of its account's chain, under a
transaction and an advisory lock, so two hosts appending at once cannot claim
the same number. A missing episode is a *gap* in the chain, not merely a
shorter list.

Each episode commits to its predecessor, and `verify` recomputes the chain
from the stored bodies. A row that was edited after the fact is visible, not
merely improbable.

Recording an episode with a caller-chosen id is idempotent: replaying the
same write reports `duplicate: true` and writes nothing. Reusing an id with a
*different* body is refused with `EPISODE_ID_REUSED`.

## Deterministic recall

The recall is lexical and deterministic: the same stems, the same basis-point
scoring and the same tie-breaks as the local store, so the same query over the
same episodes always produces the same order — from any host, at any time.

## The drill

`npm run hosted:memory:rehearsal` runs the drill against the rehearsal
database. It starts Host A as its own operating-system process and Host B as
a **separate, independent** process, and it checks nine things:

1. Host A writes two profile facts and two episodes.
2. Host B, a different process, reads the same profile back, finds the same
   number of episodes, verifies the chain, and recalls the relevant episode
   first.
3. A third host repeats the recall and gets the same order and the same
   scores.
4. The first episode is written again: one duplicate, and the count in the
   database is unchanged.
5. Another tenant sees nothing.
6. Another account in the same tenant sees nothing.
7. A host that holds the owner's session but names the other account is
   refused with `ACCOUNT_MISMATCH`.
8. A revoked session reads nothing: `ACCESS_REVOKED`.
9. The profile is filled to its ceiling of 64 facts, and the next fact is
   refused with `PROFILE_LIMIT_REACHED`.

Then the drill deletes only its own rows, verifies that the counts are zero,
drops only the schemas it created itself, and computes its verdict *after*
the cleanup — so a cleanup that failed can never be reported as a pass.

The credential and the session token never reach a command line. They go into
the child's environment, which is not in the process list, and the report
carries neither.

## What this does not close

This drill proves that a person's memory is a hosted record — reachable from a
second process, isolated by tenant and by account, chain-checked and
deterministically recalled — and nothing more.

It does not prove the memory is *correct*: the drill writes what it was asked
to write, and nothing here decides whether the agent should have remembered
it at all. The decision to remember is the orchestrator's, and the decision
itself is not recorded here.

It does not encrypt the rows at rest. It has no retention or purge policy for
a person who asked to be forgotten. It does not replicate.

The recall it proves is lexical and deterministic, so a paraphrase of a past
objective may not be found by it; a semantic projection is a later slice.

It does not make the local store and this one interchangeable: the two share
the canonical body and the hash rule, but the local file is still the local
file.

Memory is context, never authority: a fact read back here cannot define a
tool, widen a scope or stand in for an approval.

The drill uses the rehearsal database and not the canonical project unless the
operator names the canonical one, and the release gate still reports
`productionReady: false`.
