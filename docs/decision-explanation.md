# The decision explanation

"Why did you do that?" is the question a person asks when a machine did
something they did not expect.

The dangerous way to answer it is to call a model and let it narrate. A
narration is a plausible story, and a plausible story about somebody else's
machine is exactly the thing that must not be presented as a reason. It reads
well, it is unfalsifiable, and it can be confidently wrong about the very act
it claims to explain.

`src/decision-explanation.mjs` does not narrate. It **assembles**.

## Everything in the answer is cited, or is named as an absence

Every sentence in an explanation is one of three things:

1. **A fact the chain records.** It carries a citation — the sequence number
   of the entry it came from — and the entry's hash, which commits to that
   entry's contents.
2. **A fact the chain does not record.** It is named as an absence, in plain
   language, rather than filled in. "The decision records no reason" is more
   useful than an invented reason.
3. **A consequence of the facts.** The only inferences this module makes, and
   they are marked as consequences. They are mechanical: a decision that cites
   no grounds has no grounds, and a ground that appears *after* the decision it
   supposedly justified cannot have justified it.

The answer reads like this:

```
[recorded] The record at sequence 3 records that eternyx-operator read the queue, tool reader, outcome ok, because the mandate required it.
[recorded] It rests on the record at sequence 2, where eternyx-operator approved the mandate, because the operator asked for it.
[recorded] It rests on the record at sequence 1, where eternyx-operator the record of "policy.set" carries no description of what was done.
[absent] The chain records the actor as a label, so this names who the record says acted and cannot prove who it was.
[absent] This explains the record, not the world, so it can be right about the log and wrong about the cause.
[consequence] The decision is therefore explained by 2 recorded grounds, and by nothing else the chain holds.
```

Note the third line. A `policy.set` entry carries no field this surface knows
how to describe, so it says exactly that rather than inventing a description of
the policy. An explanation that flatters the record is a narration.

## The chain must verify first

A broken chain is **refused**, not narrated. A chain that does not verify
cannot support a claim about what happened, so `explain()` and `trace()` both
return `EXPLANATION_CHAIN_INVALID` before they say anything at all.

The acceptance proves this against a real tamper: a writer with filesystem
access drops the append-only trigger and rewrites a recorded payload, and the
explanation refuses rather than reading the tampered record.

## Citations come in two strengths, and both survive

A ground is named either by the **sequence number** of the entry it rests on or
by the **entry's hash**.

A sequence can be re-pointed at a different entry in a rewritten chain. A hash
cannot: the hash commits to the entry, and the chain commits to the hash. A
ground named by hash is therefore the stronger citation.

When the same record is cited twice — once by sequence and once by hash —
**both citations are kept**. A citation dropped because it duplicated another
one is a citation the reader can no longer check, so the ground carries a list
of every form in which it was cited.

## Refusals are the point

Every way this can be wrong is closed:

| Situation | Refusal |
| --- | --- |
| the chain does not verify | `EXPLANATION_CHAIN_INVALID` |
| the decision id is not in the record | `DECISION_UNKNOWN` |
| the decision id appears twice | `DECISION_AMBIGUOUS` |
| a citation names no entry | `EXPLANATION_GROUND_MISSING` |
| a citation names an unknown hash | `EXPLANATION_GROUND_HASH_UNKNOWN` |
| a ground came after the decision | `EXPLANATION_GROUND_AFTER_DECISION` |

An explanation that cannot be broken is a decoration with extra sentences.

## The console is told what it may not answer

`unsupported()` runs before the console offers an answer, so a person is never
shown a confident reply to a question the record does not support.

This surface answers questions about the **record**: what was decided, why it
was decided, what it depended on, who the record names.

It refuses questions about the **world**: was it right, what did they mean,
what would have happened otherwise, who really is the actor.

It also refuses to imply more than it has: it reports that the chain holds no
decision for the mission, how many recorded decisions carry no reason, and
that every actor in the record is a label and not an authenticated principal.

## Using it

```
npm run accept:explanation
node src/explanation-acceptance-cli.mjs run
node src/explanation-acceptance-cli.mjs catalog
```

The catalog prints the entry roles, the answerable and refused question kinds,
and the chain of a throwaway chain. It never touches a live one.

## Evidence

- `src/explanation-acceptance.mjs` — 16 stages, all passing. It measures that an explanation is assembled from the chain; that the grounds are traced in order of dependence; that a ground cited by its hash resolves and keeps both citations; that a decision with no recorded reason says so; that a decision with no grounds says so; that a citation naming nothing is refused; that a citation by an unknown hash is refused; that a ground that came after the decision is refused; that a tampered chain is refused rather than narrated; that an unknown decision is refused; that a repeated decision id is refused; that the trace lists every decision with its grounds; that the explanation names what it cannot say; that the console is told what it may not answer; that a decision with grounds still names its own absences; and that the report names what was and was not exercised.
- `test/explanation.test.mjs` — 16 tests, all passing.
- Release gate leg `a-question-about-why-is-answered-from-the-chain-and-never-narrated`.

## What this does not close

- **The chain records an actor as a label, not as an authenticated principal.** An explanation can name who the record says acted and cannot prove who it was. `actorIdentityProven: false` is in the evidence.
- **No model was called** (`modelCalls: 0`), **nothing was rendered to one** (`narrationModelWritten: false`), **no hosted candidate was run** (`hostedVerified: false`), and **no external channel was contacted** (`externalChannelContacted: false`).
- **The explanation explains the record, not the world.** It can be right about the log and wrong about the cause. The absence of a recorded reason is reported as an absence; it is not filled in.
- **The chain is tamper-evident and not tamper-proof.** A writer with filesystem access can tamper, and the refusal is the only defence — the module cannot prove the record was never rewritten.
- **The explanation is scoped to one mission and one decision id.** A decision id that repeats across a mission is refused as ambiguous rather than guessed at.
- **This is a local rehearsal.** SQLite files in one process, no network partition, no external channel, no hosted surface. It does not demonstrate that the explanation holds against a distributed or adversarial record.
