# The failure watch's page route

The failure watch decides what broke. It knows the objective, the cause and
the trace id, and it knows how to retry, back off and re-arm. What it did not
do was own the page itself — and a page that is just a message is not a
control.

`src/failure-watch-escalation.mjs` is the route. It raises the page on the
real escalation surface, so the surface owns the queue, the dedupe, the
attempt budget, the chain and the screening of the evidence.

## What a page is

A page is an escalation, and the surface is the queue that holds it:

| Fault | Reason |
| --- | --- |
| an objective measured outside its target | `SERVICE_LEVEL_BREACHED` |
| a configured subsystem that stopped reporting | `SUBSYSTEM_SILENT` |

The evidence is the objective, the kind of fault, the cause, the subsystem,
the measured value, the target, the trace id and the incident. It carries no
payload, no credential and no sample of the data that failed.

The evidence is a plain object, and the surface inspects it as the exact
bytes it serialises to. A record the guard quarantines is withheld entirely:
the body carries the reason and the digest and not the bytes.

## The rules the route keeps

* **A page is raised, not sent.** The route returns what the surface
  decided, and the surface's attempt budget decides whether a retry happens.
* **Delivery failure is not resolution.** The escalation stays open, stays
  visible in `pending()`, and ends at `undeliverable` when the budget is
  spent. Only a human closes one, and the human needs the operator key.
* **One fault raises one escalation.** The surface dedupes on the mandate,
  the reason and the subject, so a repeat is counted on the existing
  escalation instead of becoming a second page.

## Where it is wired

* `src/observability-acceptance-drill.mjs` — the drill raises its three
  pages through this route and through the real channel transport, against a
  stubbed network.
* `src/failure-watch-runtime.mjs` — the hosted runtime takes an
  `escalation` option and pages through the surface instead of through a
  caller-supplied function.

## Using it

```
npm run failure-watch:escalation
node src/failure-watch-escalation-cli.mjs --mode=local-rehearsal
node src/failure-watch-escalation-cli.mjs --path=/tmp/escalation.sqlite
```

## Evidence

- `test/failure-watch-escalation.test.mjs` — 7 tests, all passing: the page
  is raised on the surface and the chain recomputes; the evidence is carried
  and screened; hostile evidence is withheld and its bytes do not leak; a
  failed delivery is not a resolution and stays visible; one fault raises one
  escalation; the route refuses what it cannot use.
- `test/failure-watch-runtime.test.mjs` — the runtime pages through the
  surface when it is given one.
- `test/observability-drill.test.mjs` — the drill's pages are on the
  surface, and the surface's chain verifies.

## What this does not close

- **The queue is a local file.** The escalation surface that carries a hosted
  page is a local SQLite store, not a hosted queue. A deployment that pages
  from a hosted runtime still needs the surface in the deployment, and that is
  a named boundary.
- **The transport is whatever the operator configured.** A page a channel
  accepted is a message a channel accepted — not a message a human read, and
  not a message that was acted on. The surface's own evidence carries whether
  an external channel was really contacted.
- **The page is not the incident.** The watch declares an incident in the
  observability store and raises a page beside it. Closing the incident is a
  decision a human makes, and the escalation is closed by the operator key
  and not by the system.
