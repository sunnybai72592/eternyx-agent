# The mission console

Three surfaces answer three questions about a mission, and a person has to hold
all three at once to make sense of them:

1. What did the system say it would do? — the expectation contract
2. What is happening, what did it cost, and how did it end? — the mission projection
3. Why did it do that? — the decision explanation

Reading them separately means three round trips, three shapes and three chances
to show half a story. The console puts them on one screen, so the promise, the
progress and the reason can be read against each other.

`src/mission-console.mjs` assembles that screen from the records that already
exist. It writes nothing of its own, it calls no model, and every sentence it
shows is a rendering of a machine-checkable clause or a field a record carries.

## What one screen holds

```
{
  schema: 'eternyx-mission-console-v1',
  missionId,
  promise,     // the contract's own rendering, verbatim
  progress,    // the projection's progress
  cost,        // the projection's cost, with its absence named
  outcome,     // the projection's outcome
  decisions,   // the explanation's decisions and their grounds
  evidence,    // the projection's evidence
  unknowns,    // what this screen cannot say
  sources,     // which surfaces were read
  consoleHash,
  derivedFrom: 'the recorded state only'
}
```

## The promise is not rewritten

The promise shown is the contract's own `rendering` — the `goal`, `attempt`,
`done`, `ask` and `limits` strings, verbatim, with the contract hash beside
them. The console does not improve the sentence.

A smoother sentence is a weaker claim. If the contract says the system will
"read the queue and settle each item", the console shows that, not a
paragraph. The acceptance asserts the equality directly: `view.promise.attempt
=== contract.rendering.attempt`, and the same for `done` and `ask`.

## Absences are named, not filled

A mission with no expectation contract shows `promise: null` and an unknown
that says so:

> No expectation contract was stated for this mission, so the console cannot
> show what it was promised.

A mission with no cost record shows `cost.known: false` and `spentMicro:
null` — not zero. A mission with no decision shows the reason as missing. A
contract that was never settled shows the promise as unchecked.

Three absences are the ones that matter, because each of them is a place where
a dashboard would quietly invent something.

## It refuses rather than half-answers

| Situation | Refusal |
| --- | --- |
| the surface is opened outside a rehearsal | `MISSION_CONSOLE_LOCKED` |
| a source cannot be read | `INVALID_CONSOLE_SOURCE` |
| the scope is not an actor and a tenant | `INVALID_CONSOLE_SCOPE` |
| the request is not well formed | `INVALID_CONSOLE_REQUEST` |
| the chain does not verify | `CONSOLE_CHAIN_INVALID` |
| the mission has no run | `CONSOLE_MISSION_UNKNOWN` |
| two contracts exist for one mission | `CONSOLE_AMBIGUOUS` |

A broken chain yields **nothing at all**. The chain is verified before the
promise is shown, because a promise beside a broken history is a screen that
argues with itself. The acceptance proves the refusal against a real tamper: a
writer with filesystem access drops the append-only trigger and rewrites a
recorded payload, and the console refuses rather than reading the tampered
record.

## Asking is checked before it is answered

`ask()` asks the explanation what the record can support *before* it produces
an answer. A question the record cannot answer comes back with
`answerable: false`, the reasons, and the refused kinds — for example
`was-it-right`, because whether an action was right is not a question a record
answers. A question it can answer comes back with every recorded sentence
citing the chain entries it came from.

The console adds no prose to either. It shows what the explanation produced.

## The screen is reproducible

The same records show the same `consoleHash`, so two operators comparing
screens are comparing the same facts rather than two renderings of them.

## The web surface

`web/missions.html` and `web/missions.js` serve the console at `/missions`.

The wiring is in `src/local-web.mjs`:

- the page and its script are static assets served under the same content
  security policy as every other page — no inline script, no framing, no
  external origin;
- the console is a workspace surface, so the account preview is refused it
  outright with `ACCOUNT_PREVIEW_ISOLATION`;
- a console that is not configured answers `MISSION_CONSOLE_DISABLED` rather
  than an empty list, so "no records" and "no console" are not the same
  answer;
- the three endpoints are `/api/missions`, `/api/mission/view` and
  `/api/mission/ask`, all POST, all requiring the session token and the
  loopback origin;
- a refusal from the console is passed through by name — `CONSOLE_CHAIN_INVALID`
  reaches the browser as that code, not as a generic failure.

`src/mission-console-host.mjs` opens the four stores the console reads. It
never creates one: if a store is not already on disk the console is simply
absent, so the workspace cannot show an empty mission list as if it were the
truth. It is enabled by `ETERNYX_OBJECTIVE_RUNTIME_PATH`,
`ETERNYX_COST_LEDGER_PATH`, `ETERNYX_EXPECTATION_CONTRACT_PATH`,
`ETERNYX_AUDIT_CHAIN_PATH` and `ETERNYX_AUDIT_CHAIN_KEY`.

The page carries no claim of its own. It shows the promise, the progress, the
cost, the outcome, the decisions, the unknowns and the evidence, and it names
what it cannot show.

## Using it

```
npm run accept:console
node src/console-acceptance-cli.mjs run
node src/console-acceptance-cli.mjs catalog
```

## Evidence

- `src/console-acceptance.mjs` — 16 stages, all passing. It measures that one screen shows the promise, the progress and the reason; that the promise shown is the contract's own rendering; that the progress and the cost are the projection's; that the reason on the screen is the explanation's; that a missing contract, a missing cost record and a missing decision are each shown as an absence; that a broken chain yields nothing at all; that a mission that was never run is refused; that two contracts for one mission are refused as ambiguous; that a question the record cannot answer is marked before it is answered; that a supported answer is cited; that an unknown decision is refused rather than answered; that the same records show the same console; that the console names what it cannot show; and that the report names what was and was not exercised.
- `test/console.test.mjs` — 16 tests, all passing.
- `test/console-web.test.mjs` — the web surface: the page and script are served, the console is refused to the account preview, a missing console is refused rather than answered with an empty list, the endpoints require the session token, and a refusal reaches the browser by name.
- Release gate leg `a-console-shows-the-promise-the-progress-and-the-reason-together`.

## What this does not close

- **The console reads the records, not the world.** It can be right about the log and wrong about the cause. `worldChecked: false` is in the evidence.
- **No model was called** (`modelCalls: 0`), **no summary was written by one** (`summaryModelWritten: false`), **no hosted candidate was run** (`hostedVerified: false`), and **no external channel was contacted** (`externalChannelContacted: false`).
- **There is no user identity behind the console.** The operator scope is a scope and not a person. `userIdentityBehindConsole: false` is in the evidence.
- **The console assembles, it does not verify.** It can show that a record says something; it cannot show that the thing happened. The evidence digests let an operator re-derive a fact from the same record, not from the world.
- **The chain is tamper-evident and not tamper-proof.** A writer with filesystem access can tamper, and the refusal is the only defence.
- **This is a local rehearsal.** SQLite files in one process, no network partition, no external channel, no hosted surface.
- **The screen is served by the local workspace only.** It is loopback-bound and unauthenticated beyond the session token, exactly as every other operator page is.
