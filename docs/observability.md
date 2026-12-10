# Service levels, error budget and the incident record

The system measures a great deal already: latency ceilings, token spend, call
counts, chain validity, queue depths, queue wait times. What it did not have
was a way to answer the questions an operator asks at three in the morning.

- Is the system inside its service level right now?
- How much of the error budget is left?
- Are we burning that budget faster than we can afford to?
- When it is not, what happened, who saw it, what was done, and when did it
  come back?

An incident that lives only in a chat transcript cannot be learned from, and
a service level that is only ever reported as a pass or a fail hides the case
that matters: a system at 99% success against a 99.9% objective is healthy
today and already doomed, and only the *rate* says so.

## The objectives

`src/observability.mjs` declares the objectives in the code rather than in a
configuration file that could drift from the code that measures them. Each
one names the subsystem, the metric, the comparator, the target and the
window the target applies to.

| Objective | Subsystem | Metric | Target | Window |
| --- | --- | --- | --- | --- |
| `mission.success-rate` | mission-runner | success rate | at least 0.99 | 24 h |
| `queue.dispatch-latency` | objective-queue | latency | at most 4000 ms | 24 h |
| `inference.availability` | inference-gateway | success rate | at least 0.995 | 1 h |
| `lease.exclusivity` | hosted-lease | success rate | 1 | 24 h |
| `audit.integrity` | audit-chain | success rate | 1 | 24 h |
| `budget.daily-ceiling` | cost-ledger | success rate | at least 0.99 | 24 h |

## Measurement

A measurement is recorded against a named objective and the objective
decides whether it is a pass, so "are we inside the objective" is never a
separate judgement the caller makes. A measurement of the wrong kind is
refused: a success rate above one, a negative latency, or an objective that
does not exist.

## Budget and burn rate

The error budget is the share of measurements that may fail inside the
window. The burn rate is how fast that budget is being spent.

- burn rate `1` — the budget lasts exactly as long as the window;
- burn rate above `1` — the budget is exhausted early;
- burn rate below `1` — the budget replenishes.

A latency objective has no failure *rate* to spend, because it is either
inside the target or it is not. Its budget is reported as the share of
measurements that were inside the target, and a breach of it burns the whole
budget at once.

An objective with no measurements is `unmeasured`, not breached, and it is
not on the alert list. A system that alerts on silence is a system nobody
reads.

## Alerts

`alerts()` returns the objectives that are breached or whose burn rate has
passed the threshold. A breach is `critical` with the reason
`OBJECTIVE_BREACHED`; a fast burn is a `warning` with the reason
`BUDGET_BURNING_TOO_FAST`. Both name the samples, the failures, the burn
rate, the remaining budget and the target, so an alert can be acted on
without opening anything else.

## The incident record

An incident is a durable record, not a message.

- It is declared against an objective. An incident with no signal behind it
  cannot be measured back to health, so there is no way to declare one.
- It moves `declared` → `acknowledged` → `mitigated` → `resolved`, and a
  note can be added at any point before it is resolved.
- Its timeline is append-only and hash chained, and `verify()` recomputes it.
- It can only be **resolved when the objective is measurably back inside its
  target**. A resolution with no healthy measurement is refused with
  `INCIDENT_RESOLUTION_UNVERIFIED`, and so is a resolution while the latest
  measurement is still bad. The measurement that proves the recovery is
  named on the incident, so the claim can be checked later.

Closing an incident on the strength of an operator saying so is how an
incident comes back three hours later.

## The operator's screen

`report()` is one call: every objective with its current state, the alerts,
the open incidents and the chain validity. It is the first thing an operator
opens during an incident, so it is deliberately one screen rather than a
menu.

## Commands

```
npm run observability slos
npm run observability record mission.success-rate 0.98
npm run observability budget
npm run observability alerts
npm run observability report
npm run observability declare mission.success-rate sev2 "Missions failing"
npm run observability acknowledge <id>
npm run observability note <id> "restarted the worker"
npm run observability mitigate <id>
npm run observability resolve <id>
npm run observability timeline <id>
npm run observability verify
node --test test/observability.test.mjs
```

The path comes from `ETERNYX_OBSERVABILITY_PATH`.

## What this does not close

- Nothing is exported. The measurements live in a local store and there is
  no metrics endpoint, no log shipping and no alert delivery, so an alert
  reaches an operator only when an operator looks.
- The objectives are declared against subsystems whose measurements are not
  yet wired in. The store can hold a measurement and the release gate
  exercises it, but the queue, the gateway, the lease and the audit chain do
  not report their own numbers into it yet, so the objectives are currently
  measured by hand or by a test.
- The burn rate is computed over one window and one slice of history. It is
  not a multi-window, long-window burn rate with a fast and a slow burn
  condition, which is what a paging policy usually wants.
- There is no escalation, no on-call rotation and no acknowledgement timeout.
  A `sev1` incident that nobody acknowledges stays declared forever and
  nothing notices.
- The incident record proves what was recorded and that nobody rewrote it.
  It does not prove that the recorded steps were the steps actually taken.
