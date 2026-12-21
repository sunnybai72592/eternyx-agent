# The expectation contract

Phase AG is where this stops being a library and becomes something a person
uses. The first thing a person needs from an autonomous system is not speed
and not capability — it is to know what the machine is going to do before it
does it.

"I will drain the queue, and I will stop and ask you if the work needs a tool I
was not given" is a promise. "Trust me" is not.

`src/expectation-contract.mjs` is that promise. It is built to be falsifiable
rather than reassuring, and that is the whole design.

## The contract is derived, not written

Every clause is generated mechanically from the mandate manifest the human
approved — the same bytes that carry the review hash. There is no prose
written by a model and no prose typed by an operator, so the contract cannot
state something the approved mandate does not authorise.

The plain language is a *rendering* of the machine-checkable clauses, not a
substitute for them. The contract reads:

```
Goal: drain the queue
It will use only these tools: reader.
It will take at most 50 executions.
It will run at most 10 cycles.
It will run for no longer than 600000 milliseconds.
It will not reach production.
It will not make external transactions.
Done means every action it took was settled and recorded, and the mandate
reached its end state.
It will stop and ask a human if it needs a tool it was not authorised to use,
it was interrupted and cannot tell what happened, a piece of work died and
will not be retried, a piece of work was left unsettled, it ran out of cycles,
it ran out of executions, its mandate expired, it lost its lease to a newer
host, an action it took has an unknown outcome, it could not deliver an
escalation to a human, an objective it watches is outside its target, or a
subsystem it watches stopped reporting.
```

That last sentence is a list of the reasons the escalation surface already
knows. It is not a second list: a reason that is not in the contract is a
reason the system did not promise to raise, so a run that raised it broke its
contract.

## The contract is bound

It carries the review hash of the manifest it was derived from. A contract for
a mandate that was never approved does not exist, and the contract hash covers
the mandate body as well as the approval, so a changed mandate is a changed
contract.

## The contract is checked

This is the part that makes it more than decoration. A run is settled against
the contract, clause by clause, and a clause that fails becomes a **breach**
with the value that was expected and the value that was observed. A contract
nobody checks is a promise nobody can catch the system breaking.

The eight clauses are all machine-checkable:

| Clause | Checked against |
| --- | --- |
| `tool-authorised` | every tool that actually ran |
| `execution-budget` | the executions the mandate spent |
| `cycle-budget` | the cycles the mandate ran |
| `duration-budget` | the wall-clock the mandate took |
| `production-access` | whether production was reached |
| `external-transaction` | whether an external transaction was made |
| `stop-and-ask` | the reasons it actually raised |
| `completion` | whether every action settled |

A breach is **recorded**, not refused. The point of checking a contract is to
catch the break, and refusing to record it would be a quieter failure.

## The facts are observed, not asserted

This is the difference between a check and a self-report. The settlement does
not accept a caller's account of what happened. It accepts **observed facts**
— the tools that ran, read from the supervisor's cycle events; the actions
taken and whether they settled, read from the ledger; the reasons it asked,
read from the escalation surface — together with the head digest and entry
count of each of the three chains those facts were read from.

A settlement that supplies facts without that evidence has written a report
about its own conduct, and it is refused with `INVALID_SETTLEMENT_REQUEST`.

`mandate-host.observeRun()` is what produces those observations. It reads the
three stores that recorded the run and it names the chains it read them from.
It reads. It does not judge, and it does not repair.

## What a breach looks like

The acceptance includes a real run, not a fabricated one: a host runs a
mandate whose ledger holds an external action whose outcome was never known.
The observation reports `actionsSettled: false`, and the `completion` clause
breaks with the expected value `true` and the observed value `false`.

It also includes the case where the system did the right thing. A run that
tried to use a tool the mandate did not authorise was **refused before the
fact could become a breach**: the supervisor suspended with
`TOOL_NOT_AUTHORIZED`, the tool never ran, the escalation was raised, and the
contract was kept. A contract that only ever breaks would be measuring the
guard, not the contract.

## Using it

```
npm run accept:expectation
node src/expectation-acceptance-cli.mjs run
node src/expectation-acceptance-cli.mjs catalog
```

The catalog prints the clause kinds, the reasons a mandate will ask for, and
the chain of a throwaway contract store.

## Evidence

- `src/expectation-acceptance.mjs` — 21 stages, all passing. It measures that the contract states the goal, the attempt, done and what it will ask for; that every clause is machine-checkable; that the contract is bound to the approval and to the mandate body; that a contract without an approval is refused; that the contract matches a mandate the supervisor actually approved; that the reasons it will ask for are the reasons the escalation surface knows; that a run inside the contract keeps every clause; that an unauthorised tool, an exceeded budget, an unwanted production reach, an unwanted external transaction, an unpromised reason and an unsettled action are each caught; that a breach is recorded and not hidden; that a contract is settled once; that a settlement against an unknown contract is refused; that a self-reported settlement is refused; that the facts come from a real running host; that a real run that was refused never used the unauthorised tool; that a real run that left an action unsettled is caught; that the chain verifies; and that the report names what was and was not exercised.
- `test/expectation.test.mjs` — 21 tests, all passing.
- Release gate leg `a-mandate-states-what-it-will-do-before-it-does-it-and-a-run-is-checked-against-it`.

## What this does not close

- **The plain language is generated by templates, not by a model.** It is accurate and it is not fluent, and it cannot summarise a mandate that the template does not know how to describe. `plainLanguageModelWritten: false` is in the evidence.
- **There is no user behind a contract.** "Who was told" is the operator scope and not a person, so a contract cannot say to whom it was given. `userIdentityBehindContract: false` is in the evidence.
- **The settlement compares recorded facts against clauses.** It catches a run that did something the mandate did not allow. It is not a judgement that the run was good, and it does not say whether the work achieved its objective — that is what the mandate's own outcome is for.
- **The check happens after the run.** A contract is not a live interlock; the guards that stop a breach are the supervisor and the ledger, and the contract is the record that they did or did not.
- **The host observes its own stores.** The facts and the chain digests come from the same process that did the work, so a writer with filesystem access could make the record agree with itself. The chain is tamper-evident and not tamper-proof.
- **No model was called** (`modelCalls: 0`), **no hosted candidate was run** (`hostedVerified: false`), and **no external channel was contacted** (`externalChannelContacted: false`).
