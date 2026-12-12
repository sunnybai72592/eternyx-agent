# The stale mandate watcher

`src/stale-mandate.mjs`

## The problem it closes

A mandate can go quiet in two ways, and both of them are invisible:

1. It stops making progress. The supervisor keeps cycling, but every cycle
   finds no work ready, or the host keeps the slot and settles nothing. From
   the outside this looks exactly like a machine that is busy.
2. It stops and waits for a human. The supervisor suspends on ambiguity, the
   ledger keeps an action reserved, an escalation is raised — and then nothing
   happens, because a human has not answered yet.

The escalation surface already said the quiet part out loud: *both are
correct and both are quiet, and the operator cannot tell the difference
between "nothing to do" and "stopped and waiting for a decision it will never
make on its own"*. This module is the answer to that sentence.

## What it does

It watches the recorded state of the mandates and, when a mandate has gone
quiet, it writes down that it has gone quiet and what a human is being asked
to decide.

The rules it obeys, and each of them exists because the obvious version
would have lied:

1. **It never fabricates activity.** Quiet is measured from recorded events
   and nothing else. The supervisor's `idle` cycle is an idle look, not
   progress, so a mandate cannot look busy by looking. A mandate the record
   says nothing about is reported as silent rather than as working. The
   ledger's activity kinds are `grant.acquired`, `grant.renewed`,
   `action.reserved` and `action.settled`.
2. **It never re-engages without a reviewed basis.** The basis is the
   supervisor's chain, the ledger's chain and the escalation surface's chain,
   each verified before anything is derived. A chain that does not verify
   yields no assessment and no record, with `STALE_MANDATE_CHAIN_INVALID`.
   The record commits to the three chain heads it was computed from.
3. **It records, it does not act.** A re-engagement is a statement that a
   human is being asked something. It does not resume a mandate, widen a
   budget, deliver a message or contact anybody. Only a holder of the
   operator key can acknowledge or resolve one, and the machine that raised
   it can never close it.
4. **The ask is derived, never authored.** Every sentence in the record is a
   template filled from the facts. No model wrote it, and no caller supplied
   it.

## The two reasons

| Reason | Meaning |
| --- | --- |
| `ESCALATED` | An escalation for this mandate is still open and waiting for a human. |
| `QUIET` | The mandate has made no recorded progress for at least the quiet window. |

A mandate is live when the supervisor records it as `active` or `suspended`,
or — when only the ledger holds it — as `installed`. A mandate that is
`awaiting_review`, `completed`, `expired` or `retired` is not live and is
never re-engaged. A suspended mandate *is* live: it is exactly the case of a
mandate that stopped and is waiting.

## The record

Writing a re-engagement record is an explicit act, and the consent
`RECORD_STALE_MANDATE_RE_ENGAGEMENT` is required. The assessment is
recomputed at write time rather than taken from the caller's snapshot, so
what is recorded is what is true now.

The record holds:

- the facts: the mandate id, the objective (or the reason it was withheld),
  the reasons, the quiet duration and the escalation waiting time;
- the chains: the verified head of each of the three stores;
- the ask: the sentences a human is being asked to act on;
- the digests: `factsHash`, `basisHash`, `askHash` and `recordHash`, all
  recomputed on read.

A record edited underneath the index is refused with
`STALE_MANDATE_TAMPERED`. A mandate that already has an open record is not
recorded twice (`STALE_MANDATE_ALREADY_OPEN`), and a mandate that is not
stale is refused (`STALE_MANDATE_NOT_STALE`).

The states are `open`, `acknowledged` and `resolved`. An acknowledged record
is still open: a human has seen it and has not answered it yet. The decisions
are `continue`, `narrow` and `stop`, and none of them is performed here — the
record says what was decided and the mandate host does the rest.

## The boundary

The objective of a mandate and the subject of an escalation can both carry
text the world wrote. The record quotes them, so they are inspected before
they are quoted, through the same adversarial guard the rest of the system
uses. A field that fails inspection is withheld whole: the record carries the
reason and the digest, never the bytes, not even a summary of them. A
re-engagement is read by a human and may later be shown to a model, so a
channel into it is a channel into authority.

## The identity of a mandate

The three stores do not agree on what a mandate is called. The supervisor
records it under an opaque UUID and carries the human label inside the
manifest; the ledger records it under the supervisor's UUID; the escalation
surface records it under whichever of the two the raiser happened to use. The
expectation contract and the console use the human label.

The watcher works in the human label, because that is the name the console
shows and the name a human can answer to, and it resolves the other two
through the supervisor's own record rather than guessing.

## The operator CLI

```
node src/stale-mandate-cli.mjs assess
node src/stale-mandate-cli.mjs engage <mandateId>
node src/stale-mandate-cli.mjs list [--state open|acknowledged|resolved]
node src/stale-mandate-cli.mjs pending
node src/stale-mandate-cli.mjs acknowledge <id> --by <actor> --note <text>
node src/stale-mandate-cli.mjs resolve <id> <continue|narrow|stop> --by <actor> --note <text>
```

The paths come from the environment: `ETERNYX_STALE_MANDATE_PATH`,
`ETERNYX_AUTONOMY_SUPERVISOR_PATH`, `ETERNYX_MANDATE_LEDGER_PATH`,
`ETERNYX_ESCALATION_SURFACE_PATH`, `ETERNYX_STALE_MANDATE_KEY`,
`ETERNYX_QUIET_WINDOW_MS`, `ETERNYX_SCOPE_ACTOR` and `ETERNYX_SCOPE_TENANT`.

## The console

`src/mission-console.mjs` reads the records as an optional source. The
console shows the re-engagement record for a mission, and `waiting()` lists
everything a human is being asked across every mission. The console reads the
records and never writes them, and when no re-engagement source is connected
it says so in its unknowns rather than showing an empty list as if it were the
truth.

## What this does not close

- The scope is a caller-supplied label and not an authenticated person.
- The watcher reads the record and not the world, so it can be right about
  the log and wrong about the cause.
- A quiet window is a threshold and not a diagnosis: a mandate that is
  genuinely working slowly is reported the same way as one that is stuck.
- The store is one SQLite file in one process, so nothing here is exercised
  across a network partition or against a hosted surface.
- The chain is tamper-evident and not tamper-proof; the refusal is a
  detection and not a prevention.
- The guard is lexical and deterministic rather than a semantic
  understanding of an attack.
- No model was called, no hosted candidate was run and no external channel
  was contacted. A re-engagement record is not a page, not a message and not
  a notification; nothing here delivers it to anybody.

## The acceptance

`src/stale-mandate-acceptance.mjs` measures this rather than the prose:
twenty-one stages, all passing, and every negative control fails — an idle
cycle is not progress, a broken chain yields nothing at all, a record that
was not consented to is not written, a mandate that is not stale is refused,
and the machine that raised a re-engagement cannot close it.

Evidence: `staleMandateExercised: true`, `quietMandateNoticed: true`,
`reEngagementRecorded: true`, `askDerivedFromFacts: true`,
`activityDerivedFromRecords: true`, `chainsVerifiedBeforeDeriving: true`,
`recordCommitsToChainHeads: true`, `machineCannotCloseItsOwnRecord: true`,
`hostileObjectiveWithheld: true`, `reEngagementPerformsAnAction: false`,
`externalChannelContacted: false`, `worldChecked: false`,
`hostedVerified: false`, `modelCalls: 0`.

The release gate records it as
`a-quiet-mandate-is-noticed-and-a-human-is-asked-about-it`.
