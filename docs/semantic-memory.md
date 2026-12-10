# Semantic memory and trajectory recall

The retrieval the runtime had before this was lexical. Terms were normalised, rare terms were weighted, and two records matched when they shared words. That is a spelling match, not a meaning match. A record about "the aggregate of the batch" was invisible to a query about "the total of the run", and no amount of score tuning would have changed that, because the two texts share no tokens.

`src/semantic-memory.mjs` adds a deterministic **concept projection**. A small, reviewed lexicon maps surface terms to concepts. A record and a query are both projected onto the concepts they mention, and two records match when they talk about the same thing even if they use different words.

```
"the aggregate of the batch"   ->  { concepts: ['arithmetic.total'], stems: ['aggreg', 'batch', 'tot'] }
"how much did the run add up"  ->  { concepts: ['arithmetic.total'], stems: ['add', 'much', 'run'] }
```

The two share no stems. They share a concept, and the record is found.

## Three properties that are deliberate

**It is local and deterministic.** There is no embedding model, no provider call, no network. The same corpus and query always produce the same projection and the same ranking. The `perception.semantic` capability stays locked in the intelligence kernel; this is not that capability wearing a different name.

**It is a projection, not comprehension.** The lexicon is a fixed list of concepts that a human wrote down. `CONCEPTS` currently holds fifteen: `arithmetic.total`, `objective.goal`, `verification.evidence`, `scheduling.work`, `retry.recovery`, `governance.policy`, `memory.recall`, `security.access`, `latency.performance`, `cost.economics`, `failure.incident`, `data.reporting`, `text.processing`, `model.inference`, `memory.trajectory`. Anything outside them contributes tokens but no concepts. Adding a concept is a reviewed code change, exactly like adding a tool — the lexicon does not grow on its own, and no run can extend it.

**It is verifiable.** Every stored record keeps the hash of its own content and the hash of its own projection. `verify()` recomputes both from the stored body, so a record whose body was edited out from under its index is reported rather than quietly served with a stale ranking.

## What the ranking reports

Every hit says which signal carried it:

| `matchedBy` | Meaning |
| --- | --- |
| `concept` | The two texts share concepts and no stems. The match is purely conceptual. |
| `terms` | The two texts share stems and no concepts. The match is lexical, as before. |
| `concept+terms` | Both carried the match. |

The score is a blend: 60% concept overlap, 40% stem overlap, both in integer basis points. `conceptScore` and `stemScore` are reported separately so the blend can be inspected rather than trusted. A query that means nothing to the corpus returns nothing at all — there is no floor that manufactures a weak match.

## Trajectory recall

Trajectory recall asks a different question: not "which records resemble this text" but "what did we do last time something like this came up".

An agent run is recorded as a trajectory — the objective, the steps that were attempted with their outcomes, and how the run ended (`completed`, `failed`, `incomplete`, `refused`). Later, `recallTrajectories()` projects a new objective the same way and returns the past trajectories that resemble it.

The agent loop does this automatically when a trajectory store is supplied (`createAgentLoop({trajectory: store})`). The recording happens on a terminal run and records what actually happened, including the refusals, so a repeated objective can be answered from history rather than from intention.

## Scope and consent

The store is bound to exactly one `{actor, tenant}` pair and refuses to open against a database owned by a different scope. `semanticRank(memory, query)` is the bridge to the existing consent-gated memory store: it takes an already scoped handle from `src/memory.mjs`, reads only the records it was given, and never selects, injects or stores anything on its own. Consent stays where it already was.

## The CLI

```
node src/semantic-memory-cli.mjs remember --kind knowledge --title "..." --body "..."
node src/semantic-memory-cli.mjs recall "how much did the run add up to"
node src/semantic-memory-cli.mjs list
node src/semantic-memory-cli.mjs verify
node src/semantic-memory-cli.mjs project "some text"
node src/semantic-memory-cli.mjs trajectory --objective "..." --outcome completed --step math.sum:executed
node src/semantic-memory-cli.mjs trajectories "..."
```

The path comes from `ETERNYX_SEMANTIC_MEMORY_PATH`.

## What this does not close

- The lexicon is fifteen concepts. It is a projection over that list and nothing more; it cannot represent meaning that is not in it.
- The matching is bag-of-concepts and bag-of-stems. There is no word order, no negation, no scope and no coreference. "not verified" and "verified" share the same concepts.
- There is no embedding model and no learned representation. `perception.semantic` remains locked, and this does not change that.
- The trajectory records what the run did. It does not record why, and it is not a substitute for the receipts.
- The store is local SQLite on one host, with the same single-host durability and trust-anchor limits as the rest of the local runtime.
